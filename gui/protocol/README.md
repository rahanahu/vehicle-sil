# gui/protocol

[日本語](README.ja.md)

The public specification of the HTTP and WebSocket API of the GUI server (`gui/server`): request and response shapes, WebSocket messages, error `code`s and limits. The sample screens (`gui/web`) use only this API, through the client library (`gui/client`). Your own screens and tools can do the same by following this document and the examples.

| To find | See |
|---|---|
| How new fields and events are handled | "Versioning and compatibility", "Rules for readers" |
| How to send the token; the `Host` and `Origin` checks | "Authentication and Origin" |
| Requests for check, start, stop and time commands | "HTTP" |
| The `code` of a rejected request | "Error codes (`code`)" |
| How to receive the progress of a run | "WebSocket (`ws`)", "Summary (`session`)" |
| The list, values and writes of ECU variables | "ECU variables" |
| Live CAN trace streaming | "Live CAN trace" |
| Scenarios, recording actions, dashboard files | Their own sections |
| How much the server keeps; request sizes | "Limits" |

## Versioning and compatibility

The API version is `vehicle_sil_gui` (currently 7). The server writes it in the response of `GET api/app`, in the WebSocket `hello`, and in the line it prints when started with `--json`.

| Change | Version | What a reader does |
|---|---|---|
| Add a field, `type`, `code`, event, request, or optional field of the authentication message | Unchanged | Ignores or passes on what it does not know |
| Remove a field or request, change a type or meaning, change the rules on sending order | `vehicle_sil_gui` goes up | Does not read an `api/app` or `hello` of an unknown version, and reports the version mismatch |

- What a reader ignores or passes on: unknown fields, unknown `type`s, unknown events (`event`), unknown `code`s, and unknown values of fields whose set of values can grow (`phase`, `state`, `result` and others).
- On a version mismatch, waiting does not help, so the client does not reconnect. The library stops, with a `ProtocolError` for `api/app` and with `session.incompatible` for `hello`.
- **Version 7 (from 5; `v0.12.0` -> `v0.13.0`)**: the GUI server always runs with gRPC and a launcher advertising both `control-server` and `initial-control-v1`, so `api/app` has no `variables` (`available`, `reason`), the variable `state` has no `off`, and `--no-variables` is gone. Every `variables` summary adds required `initial` (`{state: "pending"}` | `{state: "ready"}` | `{state: "failed", code, peer, reason}`), and every `variables.peers[]` entry adds required `step0_eligible` (`boolean`). Version 7 is incompatible with `v0.12.0` (version 5) in both pairings (version 5 client with version 7 server, and version 7 client with version 5 server): the standard client (`@vehicle-sil/gui-client`) detects the `vehicle_sil_gui` mismatch and stops as above; the server advertises `vehicle_sil_gui` and does not verify a client protocol version, so custom clients must also check it as the reader before use. At startup before listening, the GUI server separately refuses a launcher whose exact distribution version (including pre-release) or required features (including `control-server` and `initial-control-v1`) do not match (exit code 2). Keep the server, launcher, and client on the same distribution version and update them together.
- **What is received again**: if a WebSocket message is not valid JSON, or the core fields of the `hello` or `session` summary (`id`, `state`, `launcher`, `stop`) cannot be read, the reader cannot tell what was lost. It reconnects and receives everything again from `hello`. The summary is the source of truth. Each time this happens again in a row, the wait before reconnecting grows.
- Launcher events (the contents of `event`) have the shape of the launcher's `serve [--once]` Events v4 stream (`vehicle_sil_events: 4` in `hello`; see [docs/simulation-events.md](../../docs/simulation-events.md)).
- The launcher's objects (the check and the run result in the summary and in `api/check`, findings, launcher events) are relayed with every key. The client library types the keys that screens need and keeps the launcher's whole object in `raw` (see "The launcher's keys (`raw`)" in [docs/gui-client-low-level.md](../../docs/gui-client-low-level.md#the-launchers-keys-raw)).
- Error `code` names do not change (new ones may be added). `message` is a human-readable sentence, not localized, and its wording may change. Programs branch on `code`.

## Authentication and Origin

| Check | What is accepted |
|---|---|
| Listen address | `127.0.0.1` only |
| `Host` | `127.0.0.1:<port>` only (during development, also the host of `--dev-origin`) |
| Token (HTTP) | `Authorization: Bearer <token>` (skipped only when the server is started with `--no-auth`) |
| Token (WebSocket) | The first message (`auth`) (skipped only when the server is started with `--no-auth`) |
| `Origin` (`POST` and the WebSocket handshake) | Only the server's own (`http://127.0.0.1:<port>`; during development, `--dev-origin`) |
| CORS | Not allowed. Pages from another origin cannot use the API |

- By default, the server creates a new token on every start. The token appears only after `#token=` in the URL that the server prints.
- With `--no-auth`, HTTP and WebSocket token authentication is disabled, printed/opened URLs omit `#token=...`, `--json` includes `"auth": false`, and a warning is written to stderr; `127.0.0.1`, `Host`, `Origin`, no-CORS, CSP and `--root` checks remain enforced.
- The screens the server serves (the sample screens and your own screen served with `--web`) read `#token=` from the URL they were opened with and remove it from the URL at once (`takeToken` in the client library).
- Never put the token in a URL query or a log (a token in the query is not accepted).
- The browser sets `Origin` itself. From outside a browser (Node, Python and others), set `Origin` to the server's own origin. For an example, see [examples/gui_client/run.mjs](../../examples/gui_client/run.mjs) in the repository (not included in the prebuilt tools archive).

## Rules for readers

A reader ignores and passes on unknown fields, unknown `type`s, unknown events (`event`) and unknown `code`s. It reads summaries and events part by part and skips only the parts it cannot read.

The server sends launcher events in the shape the launcher wrote them.

- `heartbeat` also passes through. Screens skip it. The server watches whether the launcher is alive and reports it in `launcher.silent_s` of the summary.
- An unknown participant `state` (such as `failed`, added by the launcher) also passes through and is merged into the summary.
- The server checks the shape of only some fields of an event (see `bad-event` below). Other fields pass through and are merged into the summary even if they are missing or of the wrong type (`ws-loose-fields.json`).

How the summary and events relate:

- **The summary is the source of truth.** The run summary ("Summary (`session`)" below) holds everything a screen needs to rebuild itself. When a screen receives `hello` or `session`, it replaces its local state with that summary.
- The server sends each event as `event` as soon as the launcher writes it. A screen applies the events it receives after `hello` to the summary.
- On reconnection (after `hello`), the server replays only log lines (after `after_stream_seq`, as far as it keeps them). Phase and participant events are not replayed; the summary holds them.
- The only state the server holds itself is what it received from the launcher and what it did to the launcher (start, stop requests).

## HTTP

Every `api/` request has these conditions:

- It needs `Authorization: Bearer <token>` unless the server was started with `--no-auth` (the token is the part after `#token=` in the URL the server printed).
- `Host` must be `127.0.0.1:<port>` (during development, also the host of `--dev-origin`).
- A `POST` is accepted only with the server's own `Origin` (during development, `--dev-origin`). A body needs `Content-Type: application/json`, and duplicate keys within the same JSON object (including after JSON escape decoding and inside nested objects such as `writes`) are rejected with 400 `invalid-json` before executing any operation (identical key names in separate sibling objects are allowed).
- Responses are JSON. A failure is `{"error": {"code", "message", "detail"}}`. `code` is the name programs read; see the table in "Error codes (`code`)" below. `message` is a human-readable sentence, not localized, that includes how to fix the problem.

### Endpoints

| Request | Response | Example |
|---|---|---|
| `GET api/app` | Information on the server and the launcher, limits | `app.json` |
| `GET api/configs` | The `.yaml` / `.yml` files under the root | `configs.json` |
| `GET api/config?file=<configuration file>` | The text of the file and its change-detection stamp (SHA-256 of its bytes, or combined digest including referenced peer files): `{file, text, stamp}` ("The text of a configuration file" below) | `config.json` |
| `POST api/check` `{file, vehicle_sil_run_request, disable, enable, manual, record, record_after_fail_ms, record_events, record_can, can_max_bytes, scenario, case, after_scenario, variant, params, strict, connect, time_policy, speed, start_paused, stop_at_ms, late_tolerance_ms}` | `{file, disable, manual, scenario, exit_code, check}` | `check-*.json` |
| `POST api/check` `{file, text, variant, strict}` | The check of an unsaved text of the file, which starts no process; the same response as above | `check-text.json` |
| `POST api/describe` `{file, variant}` | `{file, variant, exit_code, check}`: a check of the saved file that describes its executables again, for the checks of its text | `describe.json` |
| `POST api/config` `{file, text, stamp}` | `{file, stamp}`: saves the text as the file, by default only an edit that keeps the commands that run ("Saving a text (`POST api/config`)" below) | `save-config.json`, `error-commands-changed.json` |
| `POST api/run` `{file, vehicle_sil_run_request, disable, enable, manual, record, record_after_fail_ms, record_events, record_can, can_max_bytes, scenario, case, after_scenario, variant, params, strict, connect, time_policy, speed, start_paused, stop_at_ms, late_tolerance_ms, if_current?, reset_from_current?, requires_step0?, peer?, initial_inputs?, expect_xl?}` | `{instance, run_id}` (the identifier of the run it started; the summary arrives over WebSocket), `409 session-changed` if `if_current` (`{instance, run_id}`) does not match, `409 selection-stale` (`detail.mutated: false`, no reservation or dispatch) if `expect_xl` is missing, extra, mismatched, ambiguous, or stale or the same XL selector (kind and number) is assigned to multiple networks (refused before reservation), `409 channel-in-use` (`detail.mutated: false`, no reservation or dispatch) if distinct selectors resolve to the same 4-tuple or a channel is already reserved, `409 launcher-unsupported` (`detail.mutated: false`) if `peer`/`initial_inputs` requires single-run `serve --once` fallback or the receiving launcher lacks `expect-xl-v1`, or 422 `check-failed` with the findings ("Check and start" below) | `run.json`, `run-connect.json`, `error-check-failed.json` |
| `POST api/connections` `{file, network}` | `{file, network, exit_code, connections}`: where that network can be connected on this computer ("Connecting a network outside" below) | `connections.json` |
| `POST api/stop-session` `{run_id, instance, force}` | `{instance, run_id}` of the targeted run, or 409 `session-changed` | `stop*.json` |
| `POST api/time` `{command, ms?, at_ms?, value?, id?, if_time_epoch?, wait?, wait_timeout_ms?, run_id, instance}` | `{run_id, command}` (or `{run_id, command, decision}` when `wait: true`, carrying Runner's authoritative command verdict) | `time.json` |
| `POST api/write` `{run_id, instance, writes, targets, at_ms, late}` | `{run_id, operation, all_queued, operation_record?}` once every target ECU has queued or settled the operation (final outcome arrives as `operation` over WebSocket) | `write.json` |
| `GET api/session` | `{instance, session, allowed, runtime, timelines}` (`session` is `null` if none; `allowed` as in "What the server accepts (`allowed`)" below; `timelines` is the list of retained `RetainedTimelineSummary` entries, oldest first) | `session-*.json` |
| `GET api/runs/<run_id>/snapshot` (optional `?instance=<id>&peer=<name>`) | `{instance, run_id, run_state, sim_ms, sim_ns, time_epoch, holding, reason, peers}`: authoritative variable snapshot for a paused active run (`409 not-paused` while running, `409 snapshot-inconsistent` on mid-read time/epoch/schema transition, `502 snapshot-failed` / `504 snapshot-timeout` on Control Server RPC or availability projection failure; valid unknown `?peer=` names return `status: "missing"` with empty `values`/`availability` and zero gRPC calls when all requested peers are unknown, while empty/invalid query syntax returns `400 invalid-field`) or frozen final snapshot of the most recently ended run (zero gRPC calls; `409 snapshot-unavailable` when no complete final snapshot was captured) | — |
| `POST api/runs/<run_id>/step-and-read` `{instance, step_ms?, run_until_ms?, writes?, targets?, at_ms?, late?, read?, staged_operation_seq?, timeout_ms?}` | `{status, instance, run_id, time_epoch, all_writes_applied, time, writes, readings, staged_writes, operation, error}`: single-round-trip coordinated write, `if_time_epoch`-guarded time advance, pause settlement, snapshot read, and write-outcome reconciliation (`targets` is required with keys matching `writes` whenever `writes` is provided, and omitted when `writes` is omitted; `at_ms: null` is treated the same as omitting `at_ms`; `read` maps aliases to `"<peer>.<variable>"` strings or `{peer, name}` objects so dotted peer names are preserved without splitting; valid unknown references return `status: "missing"` with zero `GetSnapshot` RPCs when all requested reads are unknown, while invalid syntax returns `400 invalid-field`; `staged_operation_seq` is a `uint64` operation sequence `1..18446744073709551615`; `time` has exact 6 keys `{from_ms, to_ms, delta_ms, from_ns, to_ns, initial_hold}`; `writes` and `staged_writes` are peer-nested `{peer: {var: StepWriteOutcomeWire}}` with `""` variable key fallback when staged write items are unavailable; unqueued peer state `sent` projects as `status: "unknown"` (`status: "partial"`, `error.outcome: "unknown"`) while `queued` projects as `status: "queued"`; non-queued single-slot exclusion rejects conflicting mutations with `409 step-in-progress` and `detail.mutated: false`) | — |
| `POST api/runs/<run_id>/peers/definitions` `{instance}` | `{instance, run_id, definitions[]}` List permitted definitions and saved versions without running a command | — |
| `POST api/runs/<run_id>/peers/prepare` `{instance, definition_id, sha256}` | `{instance, run_id, peer, selection_id, ports}` Run the selected diagnostic with --describe and list its virtual CAN choices | — |
| `POST api/runs/<run_id>/peers/attach` `{instance, selection_id, assignments}` | `{instance, run_id, peer, connection_id, incarnation}` Join the selected diagnostic once with an explicit bus per port | — |
| `POST api/runs/<run_id>/peers/start` `{instance, peer, keep_inputs?, reset_inputs?, initial_inputs?, timeout_ms?}` | `{instance, run_id, peer, connection_id, incarnation}`: start or restart one individual participant via Control Server `StartPeer` ("Individual peer start and stop" below) | — |
| `POST api/runs/<run_id>/peers/stop` `{instance, target: {peer, incarnation, connection_id}, timeout_ms?}` | `{instance, run_id, peer, connection_id, incarnation, forced}`: stop one individual participant pinned to `{peer, incarnation, connection_id}` via Control Server `StopPeer` ("Individual peer start and stop" below) | — |
| `POST api/prepare` `{file, variant, disable, enable, manual}` | `{instance}`: prepares a persistent launcher when eligible (`runtime` updates arrive over WebSocket) | — |
| `GET api/dashboard?file=<configuration file>` | The dashboard file next to the configuration file: `{file, path, found, errors, dashboard}` | `dashboard*.json` |
| `GET api/scenarios?file=<configuration file>` | The scenarios in `scenarios` next to the configuration file (or `paths.scenarios` in `vehicle-sil.yaml`): `{file, directory, found, scenarios, truncated}` | `scenarios.json` |
| `POST api/scenario` `{file, text, overwrite?}` | `{file, stamp}`: validates and atomically saves a scenario YAML file under `scenarios/<relative>.yaml` ("Saving a scenario (`POST api/scenario`)" below) | — |
| `GET api/recording` | The applied writes of the current (last) run as scenario YAML: `{recording}` (`null` if there is no run) | `recording.json` |
| `GET api/timeline/<run_id>` | The timeline file of a run with a recorded timeline, as the launcher wrote it (not wrapped in an object) | — |
| `GET api/runs/<run_id>/can/summary` | CAN recording retention summary and per-network drop counts for a live or kept run ("Querying CAN history" below) | — |
| `GET api/runs/<run_id>/can/frames` | Filtered, `frame_seq`-cursor-paged CAN frames (`network`, `can_id`, `can_id_prefix`, `extended`, `rtr`, `fd`, `pgn`, `sa`, `da`, `da_kind`, `from_ns`/`from_ms`, `to_ns`/`to_ms`, `direction`, `after_seq`, `before_seq`, `limit`, `scan_limit_chunks`, `decode`) | — |
| `GET api/runs/<run_id>/can/buckets` | Equal-width time-bucketed CAN frame counts (same filter params plus `bucket_count`, `scan_limit_chunks`, `after_seq`) | — |
| `GET api/runs/<run_id>/can/latest` | Per-`(network, extended, id)` latest CAN frame summary across the retained recording (first-seen order, optional `max_keys` `1..65536`, default `4096`, optional `decode`) | — |
| `GET api/runs/<run_id>/can/j1939/messages` | Reconstructed 1-message=1-row J1939 messages (BAM, RTS/CTS, single frames) ordered by `(at_ns, first_seq)` (`network`, `pgn`, `pgn_prefix`, `sa`, `da`, `da_kind`, `transport`, `status`, `from_ns`/`from_ms`, `to_ns`/`to_ms`, `direction`, `after_at_ns`/`after_seq`, `before_at_ns`/`before_seq`, `limit`, `scan_limit_chunks`, `decode`) | — |
| `GET api/runs/<run_id>/can/j1939/messages/<seq>` | Full reconstructed J1939 message + chronological constituent raw CAN frames for canonical `first_seq` (`404 not-found` when neither found nor evicted; `400 unsupported` when no live gRPC or `.canlog` backend is available) | — |
| `POST api/runs/<run_id>/can/exports` `{format?, networks?, can_ids?, extended?, rtr?, fd?, pgns?, sas?, das?, da_kind?, from_ns?, to_ns?, from_ms?, to_ms?, on_unsupported?}` | Stage a Vector ASC (`.asc`) export of a completed run's verified `.canlog` and return `{instance, run_id, export_id, filename, size_bytes, api_download_path, download_url, scope, report}` ("Saved CAN log ASC export" below) | — |
| `GET api/runs/<run_id>/can/exports/<export_id>` | Bearer-authenticated attachment download of a staged `.asc` export (`GET can-exports/<ticket>/<filename>` provides the matching browser `<a download>` capability URL) | — |
| `GET api/can-monitor` | Current or last standalone external CAN monitor summary: `{instance, monitor}` (`monitor` is `CanMonitorSummary \| null`; "Standalone external CAN monitor (`api/can-monitor`)" below) | — |
| `POST api/can-monitor` `{registry_uri, networks, participant_name}` | `{instance, monitor}`: attach a passive standalone CAN monitor (`vehicle_sil_launch monitor`) to a local loopback SIL Kit registry (`409 already-running` when a run or monitor is active; `400 unsupported` when launcher lacks `can-monitor`) | — |
| `POST api/can-monitor/stop` (`{}` or empty body) | `{instance, monitor}`: gracefully disconnect the active standalone external CAN monitor (idempotent) | — |
| `GET api/can-codecs` (optional `?network=<name>`) | List registered server-scoped runtime CAN/J1939 signal codecs: `{instance, available, reason, codec_revision, networks, items, sync_warnings}` ("Runtime CAN/J1939 signal codecs" below) | — |
| `POST api/can-codecs/register` `{network, file, format?, mode?}` or `{network, filename, text, format?, mode?}` | Register a YAML/DBC/JSON signal codec on `network`: `{instance, codec_revision, codec, warnings}` (`409 codec-conflict`, `422 invalid-codec`, `413 too-large`, `503 codec-unavailable`) | — |
| `POST api/can-codecs/unregister` `{id}` / `{network}` / `{all: true}` | Remove one codec, one bus, or all codecs: `{instance, codec_revision, removed_ids}` | — |
| `POST api/can-codecs/decode` `{kind: "raw" \| "j1939", ...}` | Decode a selected Raw CAN frame or reconstructed J1939 message against registered codecs on its bus (`CanCodecDecodeResponse`, including `codec_revision`) | — |
| `POST api/can-codecs/decode-batch` `{items: [{kind: "raw" \| "j1939", ...}, ...], max_signals?: 1..64}` | Decode compact row summaries for up to 2,000 Raw CAN frame and/or reconstructed J1939 message rows in input order in one C ABI batch (`{codec_revision, items: [CanRowDecodeSummary \| null, ...]}`) | — |

- The `api/app` response holds the server version, `instance` (changes on every start), the root, `initial_file`, the launcher (`usable`, `problems`, the contents of `version --json`), the limits (`limits`), and optional `features` (server capability strings, currently including `"sample-provenance-v1"`). `limits` includes `speed_min`, `speed_max`, `speed_default` (the speed of a run that starts without `speed`: `1`), `step_ms_max`, for variables `watches`, `watch_variables`, `watch_period_ms_min`, `watch_period_ms_max`, `writes_per_request`, `write_at_ms_max`, `write_timeout_s`, and for live CAN trace `can` (`max_frames`, `max_frames_per_network`, `max_bytes`, `ws_batch_frames`, `ws_period_ms_min`, `ws_period_ms_default`, `ws_period_ms_max`) and others.
- Each file in `api/configs` has `path` (relative to the root, separated by `/`), `modified`, `size` and `simulation` (whether it starts with `vehicle_sil_simulation`). The list as a whole has `truncated`.
- `check` in the `api/check` response is the result of `check --json` as is. The response is 200 even if the check fails.
- For `api/write`, see "ECU variables" below; for `api/runs/<run_id>/can/exports`, "Saved CAN log ASC export (`api/runs/<run_id>/can/exports`)"; for `api/can-monitor`, "Standalone external CAN monitor (`api/can-monitor`)"; for `api/can-codecs*`, "Runtime CAN/J1939 signal codecs (`api/can-codecs*`)"; for `api/scenarios` and `scenario`, "Scenarios"; for `api/recording`, "Recording actions (`api/recording`)"; for `api/timeline`, "Timeline of a scenario run (`api/timeline`)"; for `api/dashboard`, "Dashboard files". The `file` of `api/dashboard` goes through the same checks as for `api/check` (`invalid-path`, `outside-root`, `not-a-configuration`, `file-not-found`).
- Once the server has begun to shut down, `api/prepare`, `api/run`, `api/check`, `api/describe`, `POST api/config`, `POST api/scenario`, `api/connections`, `api/time`, `api/write`, `POST api/runs/<run_id>/step-and-read`, `POST api/runs/<run_id>/peers/start`, `POST api/runs/<run_id>/peers/stop`, `POST api/runs/<run_id>/can/exports`, `POST api/can-monitor`, and `POST api/can-codecs/*` return 503 `shutting-down`.

### Direct Vector XL diagnostics

Start the authenticated GUI server with `--direct-xl PEER SIL DIRECT BRIDGE` for each approved diagnostic. PEER is a saved peer YAML relative to the configuration root. The three executable paths come from the administrator and relative paths use the server's startup directory. Use a single SIL executable without extra arguments and the peer directory as the working directory. Each peer has one registration and each SIL executable has one direct counterpart. Keep these files under administrator control. Direct diagnostics cannot be enabled with `--no-auth`.

1. `GET api/direct/candidates` returns the server instance and approved candidates without starting any tools. Only after explicit selection, send `{instance, id, version}` to `POST api/direct/prepare` using the candidate's opaque ID and version. The launcher checks the definition, executable and directory before running live `--describe`. The response lists channels under a new version. Cancel by discarding the selection.
2. `POST api/direct/start` takes the same three fields with the channel ID and preparation version. This consumes the selection once. The server reserves the row and channel before waiting, verifies the files and device again and passes the pinned hardware tuple to the direct executable. An external sharing notice is distinct from an exclusive GUI reservation. Starting may send CAN frames even if readiness is never confirmed. Never retry automatically.

```json
{
  "instance": "<instance from GET api/direct/candidates>",
  "id": "<channel id from POST api/direct/prepare>",
  "version": "<version from POST api/direct/prepare>"
}
```
3. `GET api/direct` returns all outstanding targets. A normal Run stop leaves them alone. Stop all sends the pinned Run stop and `POST api/direct/stop-all` with `{instance, targets}` independently. Include every displayed direct ID exactly once, even while starting, stopping or awaiting cleanup. A changed set, duplicate or concurrent batch returns 409 with no new stops. Check each result's request and release independently. A lost reply leaves delivery unknown. Refresh before another explicit operation. The channel remains reserved until cleanup is confirmed.

### `disable` and `manual`

| What you send | Response |
|---|---|
| A participant name that is not in the check result of that file | 400 `unknown-participant` |
| The same name twice in one list | 400 `invalid-field` |

- A name in both `disable` and `manual`, and a name in `enable` that the file does not have, are for the launcher to refuse: they show as findings of the check (`api/check`) or as 422 `check-failed` (`api/run`).

A participant in `manual` is passed to the launcher in its request file; the launcher does not start it and waits for it to join (see "Starting a participant yourself (`manual`, `--manual`)" in [docs/simulation-config.md](../../docs/simulation-config.md#starting-a-participant-yourself-manual---manual)).

- `manual: true` in the configuration file appears in `participants[].manual` of the check result.
- The command to start the participant arrives in that participant's event (`state` is `manual`) as `command`, `working_directory` and `command_line`, and stays in `participants` of the summary (examples: `check-manual.json`, `ws-manual.json`).
- If the registry is not on a loopback address, the environment variables to set when starting arrive in `environment` of the same event (`{"VEHICLE_SIL_LISTEN_ON_NETWORK": "1"}`) and stay in the summary too. The server passes them on without looking at them.

### `speed` and `start_paused`

Send `speed` (`"max"` or a number) and `start_paused` (`true`) to choose them. Leave the field out to choose nothing: a `null` is refused (400 `invalid-field`), as for every field.

- A numeric `speed` must be from `limits.speed_min` to `limits.speed_max` (the same as the launcher).
- Without `speed`, the run goes at real time (`limits.speed_default`, `1`). A run started from the command line or Python goes as fast as possible by default; the GUI's default is real time.

### Connecting a network outside (`connect`, `time_policy`, `api/connections`)

A `can` or `ethernet` network can be connected to a real bus through the launcher's bridge (see "Connecting a bus outside (`--connect`)" in [docs/simulation-connect.md](../../docs/simulation-connect.md)). A screen does it in three steps:

1. **List**: `POST api/connections` `{"file": "simulation.yaml", "network": "ETH_EXT"}` runs `connections --json --network ETH_EXT` of the launcher and answers `{file, network, exit_code, connections}`. `connections` is the launcher's JSON as is ("`connections --json`" in docs/simulation-run.md): `networks[]` has one entry for each backend of this OS, and `list.targets[]` has `value`, `label`, `detail`, `usable` and `reason`. Ask for a network only when the user opens it: only that network's bridge is started, so a computer that runs SIL Kit only gets no Npcap prompt. `network` must be a network of the file (`networks[].name` of its check; every variant has the same networks, so the file is listed without one). For a name that the file lacks, the launcher's usage error becomes 400 `unknown-network`: the message quotes the launcher, and `detail` is `{network, findings}` (the launcher's findings). The list waits in the queue of the checks (503 `check-busy` as for `api/check`). Example: `connections.json`.
2. **Choose**: send `connect` in `api/check` and `api/run`. For Ethernet, use a value such as `{"ETH_EXT": {"physical": "enp3s0", "virtual": "tap:vsil0"}}`. Either field may be omitted. `{"ETH_EXT": {}}` keeps the network on SIL Kit only. Each NIC selector is a usable `value` of the corresponding backend in the list. Use `packet` and `tap` for physical and virtual on Linux, or `npcap` for either on Windows. Use different adapters when both fields are present. String targets remain valid, including CAN selectors, legacy `tap:` Ethernet targets, and `"none"`.
3. **Check and start**: the check says where each network goes (`networks[].outside`) and whether the run keeps real time (`time_lock`). A selected virtual NIC is reported in `virtual_target` in check, state, and result. For virtual-only Ethernet, `target` is `"none"`. `time_policy` (e.g. `"free"`) lifts that lock: the network is still connected, and the check gives the note `outside-not-real-time`. The launcher decides what a policy means and whether pause, step and speed are allowed (`allowed` of the summary). The server passes `connect` and `time_policy` on in the request file and has no rule of its own about the time. Examples: `check-connect.json`, `run-connect.json`.

**The guard (`target-not-listed`)**: for a network of the file, a target other than `"none"` is passed on only if the last list of that network of that file gave it with `usable: true`, written exactly so, and the file has not changed since that list. `api/check` compares after its check, in the queue of the checks; `api/run` compares right before it starts the launcher. Otherwise the answer is 400 `target-not-listed` (`detail` `{network, target}`; the message names the first usable values of the list) and nothing is started: list the network again and choose from it. So a value from the browser reaches a bridge's device only when the launcher has listed it on this computer. The comparison is of the exact text: `packet:enp3s0` is not the listed `enp3s0` here, although the launcher takes both as one target, so give the `value` as listed. Asking for a new list of a network ends the last one at once, and a list that gives no answer (502, 504, or the server's end) leaves none. Example: `error-target-not-listed.json`. If the report still describes the saved configuration, `api/check` includes it in `detail.check`. The client can refresh the network kinds from that report. The request is still refused, and a new check or run must validate the current selections.

- A network in `connect` that the file lacks connects nothing: the server leaves it to the launcher, which leaves it out with the note `connect-network-unused`, as it does for a request file of a test bench (on the command line, `--connect` with such a network is an error). If the file changes between a run's check and its start, a run that connects anything is refused with `target-not-listed`, since the file may have that network by then.

- The server preserves the submitted NIC selections in `session.intent.connect` for the run. A client can reuse this intent for reset after validation against the current listings.
- The launcher's `outside` events and `outside[]` of its `state` event are passed on as they are.

### Check and start (`api/check`, `api/run`)

The optional integer `stop_at_ms` (1–10^12) gives the virtual stop time. The optional integer `late_tolerance_ms` (0–10^12) gives the wall-clock pacing tolerance. Both fields apply to Check and Start. Check returns the resolved `time_step_ms` after Describe. The optional string `after_scenario` (`"stop"` or `"pause"`, default `"stop"`) chooses whether a passed scenario stops the run or pauses at the scenario end virtual time and hands over to manual control; `"pause"` requires `scenario` to be set and `stop_at_ms` to be omitted (400 `invalid-field` otherwise). The optional non-empty string `case` selects a named case from a multi-case scenario. When a multi-case scenario is checked without `case`, `POST api/check` still returns HTTP 200 with `check.result: "usage"` while preserving `participants`, `networks`, `hot_eligibility`, and `scenario` (`case: null`, `cases`, `params`, `param_meta`, `missing_params`).

- **Start**: of several `api/run` requests sent at the same time, only one starts a run. The others get 409 `starting` while a run is starting, and 409 `already-running` while a run is running (or stopping). Optional GUI-only `if_current: {"instance": <string>, "run_id": <string or null>}` (`run_id: null` only before any run has registered on this server, or the latest registered `run_id` including an ended run afterwards; `if_current: null` or malformed shapes are 400 `invalid-field`) is checked synchronously in the same step that acquires the start slot: if `if_current.instance` or `if_current.run_id` does not match, `POST api/run` fails before starting any launcher with 409 `session-changed` (if `if_current` matches a run that is still running or stopping, it fails with 409 `already-running`; if another start is in flight with the same baseline, 409 `starting`). `if_current` is accepted by `api/run` only (rejected by `api/check` with 400 `invalid-field`) and is never written to the launcher's request file, `session.intent`, or launcher CLI arguments. The response is `{instance, run_id}`, and the summary of the new run arrives over the WebSocket stream as `session`. **Ordering with WebSocket**: the server broadcasts the initial `session`, `variables`, and any buffered pre-start events over WebSocket *before* the `POST api/run` HTTP response resolves. External HTTP+WS clients must accept events (and even a fast `session` with `state: "ended"`) arriving before `POST api/run` returns (see [examples/gui_client/run.mjs](../../examples/gui_client/run.mjs) and [examples/gui_client/time-and-stop.mjs](../../examples/gui_client/time-and-stop.mjs)).
- Use optional GUI-only booleans on `api/run` to protect initial parameters. `requires_step0: true` declares a separate initial write. `reset_from_current: true` requires a registered `if_current` target. After concurrency checks, reset fails with 409 `reset-parameters-unavailable` if initial parameters were declared or may have been sent. Tracking is bounded by the variable limit per run. If repeated schema replacements exceed that many distinct write targets, reset is also refused. Ordinary starts are unaffected. Both flags stay out of the launcher request and session intent.
- **Initial single-peer start (`peer`, `initial_inputs`)**: `POST api/run` accepts optional `peer` (non-empty single-line UTF-8 participant name, up to 256 bytes) and optional `initial_inputs` (mapping of variable names to `bool`, signed 64-bit `int`, or finite `float`; requires `peer`, otherwise 400 `invalid-field`). Both fields are accepted on `api/run` only (rejected by `api/check` with 400 `invalid-field`) and are never written to the launcher request file or `session.intent`; instead `ServeRuntime` forwards them on the persistent `serve` `run` command. Because `session.intent` does not retain `peer` or `initial_inputs`, a subsequent `reset_from_current: true` against that run is refused with 409 `reset-parameters-unavailable` without starting a bulk run (start explicitly instead). If the configuration cannot use a persistent resident and requires single-run `serve --once` fallback, `POST api/run` refuses the request with 409 `launcher-unsupported` (`detail.mutated: false`).
- **Start after a check**: `api/run` validates `disable`/`manual` participant names against the saved configuration and runs the launcher's own single `check` when starting. If the check does not pass (`result` is not `passed`), the run does not proceed and the response is 422 `check-failed`. Its top-level `message` summarizes the first error (or warning) finding (`file:line: message (+N more)`), and `detail` is `{result, findings}`: `result` is the check's `result` (`failed`, `unreadable` or `usage`), and `findings` are the `findings` that `api/check` returns for the same request (the same objects). A check that passes with warnings or notes starts the run. Fix the findings, then send `api/run` again; the request is refused before any session becomes active, so there is nothing to stop. Example: `error-check-failed.json`.
- **The intent and the request file**: the body is `file` (this server's field: the configuration file, relative to the root) and the keys of the launcher's request file (`schema/run-request.schema.json`; "Request files (`--request`)" in [docs/simulation-run.md](../../docs/simulation-run.md#request-files---request)), with the same names and value forms: `variant` (a string), `params` (an object of parameter name to a string, a number or a boolean), `scenario`, `disable`, `enable` and `manual` (lists of participant names), `strict` (a boolean), `connect` (an object of network name to target) and `time_policy` (a string) ("Connecting a network outside" above), `speed` and `start_paused` (for `api/check` too: the launcher's check uses them for its rules about time and about a scenario). `vehicle_sil_run_request` may be sent as `1`, and `$schema` as a text (it is dropped). The names of the keys and the forms of the values are those of the request file; `file` is added, and `scenario` is a name from the listing of `api/scenarios`, not a path from the directory of the configuration file. The server checks the form of each value (the body is at most 64 KiB; of `api/check`, 6 MiB + 64 KiB) and the paths (`file`; `scenario` against the listing of `api/scenarios`), writes the intent into a request file of its own (readable by this user only; removed when the check or the run has ended) and gives the launcher `--request <that file>`. What the values mean for the file (is there that variant, can `disable` and `manual` be used together, does the scenario have those `params`) is the launcher's to say: it shows as a finding (`api/check`) or as 422 `check-failed` (`api/run`), and a finding that is about the request file names it "the request" (the temporary file is gone by the time you read it). `params` without `scenario` is not refused: as with any request file, the launcher uses `params` only when a scenario runs, and ignores them otherwise. The names that `disable` and `manual` may take are those of the check of that variant.
- **A choice that is not made is a key that is left out.** A `null` is refused (400 `invalid-field`). The keys of the launcher's side of a run (`control`, `timeline`, `log_dir` and others) are unknown fields (400 `invalid-field`): the server decides them. The `scenario` to send is the `path` that `api/scenarios` lists (relative to the root); the server writes it relative to the directory of the configuration file, which is where the request file reads it from. A launcher without the feature `request` cannot be used (`api/app` says so in `launcher.problems`).
- **Check**: `api/check` requests sent at the same time are not rejected; they run one at a time. If too many requests are waiting, or the wait exceeds the check time limit (`limits.check_timeout_s` in `api/app`), the response is 503 `check-busy`. `api/run` validates metadata through the launcher (`check --file-only --json` or resident `prepare`, when supported) and checks once inside the started launcher run using `limits.check_timeout_s`.

### The text of a configuration file (`api/config`, `text` of `api/check`, `api/describe`)

For a screen that edits a configuration file and checks it before it is saved.

- **Reading**: `GET api/config?file=<configuration file>` returns `{file, text, stamp}`. `text` is the bytes of the file read as UTF-8, as they are: a BOM stays at its start, and the line ends (CRLF, a last line without one) are not changed. `stamp` is a 64-character lowercase hexadecimal change-detection digest: for a direct-only vehicle file it is the SHA-256 of those bytes, and when the file references `peer` definitions it covers the vehicle file together with its referenced peer files. Clients pass the returned `stamp` back unchanged to `POST api/config`. `file` goes through the same checks as for `api/check`, and must be a configuration file as `api/configs` tells one: a path with a part that starts with `.` (also after following links), or a file without `vehicle_sil_simulation` in its first 4096 bytes (a UTF-16 file among them), is 400 `not-a-configuration`, so no other YAML file under the root is read for a screen. A file larger than 1 MiB is 413 `config-too-large`; a file that is not UTF-8 text (a NUL byte, bytes that are not UTF-8) or that cannot be read is 422 `config-unreadable`. Example: `config.json`.
- **Checking a text**: `api/check` with `text` (a string) checks that text as the content of `file`: its relative paths are from the directory of `file`, and the findings name `file`. `file` is a configuration file that exists under the root, as for `api/config`. With `text`, the body takes only `file`, `variant` and `strict` (and `$schema` and `vehicle_sil_run_request`); any other field is 400 `invalid-field`, because a check of a text checks the configuration, not the choices of a run. The response has the same shape as without `text` (`disable` and `manual` are `[]`, `scenario` is `null`). `text` is at most 1 MiB as UTF-8 (413 `text-too-large`). Example: `check-text.json`.
- **No process starts**: the launcher checks the text with `--text-from-stdin` and `--descriptions` ("Saved descriptions" in [docs/simulation-check.md](../../docs/simulation-check.md#saved-descriptions---write-descriptions---descriptions)). It takes each participant's `--describe` output from descriptions that the server saved from a check of the saved file, if the participant's `command` and its executable are as they were then; any other participant is `not_described`. The server keeps those descriptions per `file` and `variant` in a temporary directory of its own (removed when it stops; no answer names them). When it has none, or the saved file has changed since they were made, it first checks the saved file (with that `variant` only), which starts each executable with `--describe`, as the check of the Run screen does; both checks take one turn of the queue of the checks. If that check cannot read the file or its variant (`unreadable`, `usage`; a variant that only the text has, say), or ends in an error (`check-timeout`, `launcher-output`, `launcher-start`), the text is checked with no descriptions, and the saved file is not checked again for its texts until it changes or `api/describe` asks for it (whose answer shows what went wrong). A participant without saved descriptions is `not_described`, and the check still `passed` even when every participant is: `participants[].status` says which were not compared; `api/describe` describes them again (a participant that only the text has needs the file saved first).
- **Describing again**: `POST api/describe {file, variant}` (`file` as for `api/config`) checks the saved file and saves its descriptions again (after an executable was built again, say). The response is `{file, variant, exit_code, check}` with that check (`variant` is `null` when none was given). Example: `describe.json`.
- **What the server keeps of the saved file**: the names that `disable` and `manual` may take and the lists of `api/connections` are those of the saved file; a check of a text neither uses nor changes them. `api/check` without `text` reuses and populates the saved descriptions cache for unchanged executables (falling back to live `--describe` if an executable changed, and bypassing `--descriptions` when `connect` is given); `api/run` writes no descriptions.
- Both go through the queue of the checks, as `api/check` does (`check-busy`, `check-timeout`).

### Saving a text (`POST api/config`)

`POST api/config {file, text, stamp}` writes `text` as the content of `file`. Whether an edit may be saved is the launcher's rule: the server has it check the text with `check --compare-commands` against the saved file ("Comparing the commands that run" in [docs/simulation-check.md](../../docs/simulation-check.md#comparing-the-commands-that-run---compare-commands)) and reads only `commands` and `result` of that check; it compares no YAML itself. By default it saves only an edit whose `commands` is `"same"`: the networks, the mapping of the networks, `external` and the other keys that the launcher does not compare. The options of the server change that: with `--no-save` nothing is saved; with `--allow-command-changes`, an edit that changes the commands that run, and a new file, are saved too (then whoever has the token can run any command as the user of the server: see "Security" in [docs/gui.md](../../docs/gui.md#security)). `allowed.save` says which applies ("What the server accepts (`allowed`)" below).

The body has exactly these 3 fields (another field is 400 `invalid-field`). `text` is at most 1 MiB as UTF-8 (413 `text-too-large`; the body may be as large as that of `api/check`). `stamp` is the `stamp` that `GET api/config` gave for the file, or `null` for a new file. The server goes through these steps in order and stops at the first refusal:

1. With `--no-save`: 403 `save-disabled`.
2. Where. With a `stamp`, `file` is an existing configuration file, as for `api/config` (400 `not-a-configuration`, 404 `file-not-found`, ...). With `stamp` `null` and no `--allow-command-changes`: 403 `commands-changed` (a new file has no saved file to compare with). With `--allow-command-changes`, a new file must end in `.yaml` or `.yml`; its directory must exist (404 `file-not-found`); a file that is there already is 409 `config-changed`. Both an existing file and a new one must be where `api/configs` lists configuration files: under the root also after following links (400 `outside-root`), through no linked directory (a file that is a link is fine), with no part that starts with `.`, at most 6 directories below the root, not a dashboard file (`*.dashboard.yaml`) and not in a directory named `scenarios`, by the name sent or after following links (400 `not-a-configuration`). `text` must have no NUL character and must have `vehicle_sil_simulation` in its first 4096 bytes (422 `config-unreadable`). So the server writes only configuration files that `api/configs` lists and that `api/config` reads again.
3. The stamp: the current stamp of the file (including its referenced peer files, if any) differs from `stamp`: 409 `config-changed`. Read the file again, make the edit on that text and save with the new stamp.
4. The launcher checks the text as the content of `file` with `--text-from-stdin` and the saved descriptions, so no process starts, and with `--compare-commands <file>` (not for a new file). When the text defines `variants:` (so the initial check without a variant returns `result` `usage` with a non-empty `variants` list), the server checks every variant listed by the launcher in order and applies the same decision to each one. A text whose `result` is `unreadable` or `usage` is 422 `config-unreadable`, whatever the options. Without `--allow-command-changes`, `commands` other than `"same"` (`"changed"`, `"not_compared"`, `null`) is 403 `commands-changed`: what cannot be compared is not saved. The message has the launcher's finding (`commands-changed`, `commands-not-compared`), and `detail` holds `{result, commands, findings}` of that check. An error elsewhere in the text (`result` `failed`) does not stop a save.
5. The file is resolved once more (a symbolic link that now leads to another file is 409 `config-changed`; the launcher of step 4 compared with that resolved file) and the stamp is compared once more, then the server writes the text as UTF-8 bytes, as it is (a BOM, CRLF and a last line without a line end stay as sent), to a new file in the same directory whose name starts with `.vehicle-sil-gui-save-` (never listed), and puts that file in the place of `file`. An existing file keeps its mode; a symbolic link keeps pointing to the file, which gets the new content. A file that cannot be replaced (another program has it open on Windows, the file is read-only for this user, the directory cannot be written) is 409 `config-busy`, and the new file is removed. A new file never replaces a file that another program made after step 2 (409 `config-changed`): it is put in place with a hard link, or, on a file system without them, an empty file is made first and fails when one is there. On POSIX, the directory is synced after the replacement.

The response is `{file, stamp}`, with the stamp of the saved content. A save takes one turn of the queue of the checks (503 `check-busy` as for a check). What the server kept of the old content is dropped: its descriptions are made again before the next check of its text, so the executables of the saved file describe themselves then (with `--allow-command-changes`, a new command runs with `--describe` at that point), and a `connect` needs a new list of `api/connections`. The second comparison of the stamp narrows the time in which another program can change the file between the check and the replacement; it does not close it. Examples: `save-config.json`, `error-commands-changed.json`.

### Run targeting (`instance` and `run_id`)

Obtain `instance` from `GET api/app`, `GET api/session`, `POST api/run`, or WebSocket `hello`, and `run_id` from `POST api/run`, `GET api/session` (`session.id`), or WebSocket `hello` / `session` / `event`. All three run-scoped POST endpoints require both fields uniformly:

| Endpoint | `run_id` and `instance` rule | On mismatch |
|---|---|---|
| `POST api/stop-session` | Both `run_id` and `instance` are **required** (`400 invalid-field` if either is missing or empty) | `409 session-changed` (nothing stopped) |
| `POST api/time` | Both `run_id` and `instance` are **required** (`400 invalid-field` if either is missing or empty) | `409 session-changed` (nothing sent) |
| `POST api/write` | Both `run_id` and `instance` are **required** (`400 invalid-field` if either is missing or empty) | `409 session-changed` (nothing written) |

### Stop (`api/stop-session`)

The GUI Client requires an `instance` in successful `api/session` and `api/run` responses. If it is missing, the operation fails with a message to use the GUI server from the same release. A start request may already have reached the server. Check the current run before retrying.

To stop a run, use `POST api/stop-session` with `{"run_id": <string>, "instance": <server instance>, "force": <boolean>}` (`force` is optional; if omitted, it is `false`). `instance` is the identifier in the `api/run` or `api/session` answer or the WebSocket hello. If the instance differs, or another run is current or starting, it returns 409 `session-changed` and sends no stop. The check and the stop are made together, before another request can change the current run. A field other than `run_id`, `instance` and `force` (or a null) is refused with 400 `invalid-field` and nothing is stopped, as for the other endpoints.

| `force` | What it does | If a stop is already requested |
|---|---|---|
| `false` | Stops in order (`{"command":"stop"}` on the launcher's stdin) | Nothing |
| `true` | Stops without waiting (`stop` twice if no stop was requested yet, once more if one was) | Nothing |

- Returns `{instance, run_id}` instead of 409 when the targeted run has already ended (calling it again gives the same result).
- The GUI Client sends `api/stop-session` with the `run_id` and `instance` it knows. It holds a stop requested during its own start until the start answer identifies that run. If no run is known or the start answer is lost or unreadable, it reports that no stop was sent; the run may have started. Inspect the current session before asking to stop again. This prevents a delayed stop from affecting a later run started by another screen.
- The progress of the stop shows in `stop` of the summary and in the launcher's `command` / `phase` events.
- A launcher that does not read stdin does not stop this way (stopping the server stops it with a signal).

### Time commands (`api/time`)

Machine-readable contracts: `openapi.yaml` (OpenAPI 3.1.0 covering all `/api/*` HTTP operations, for example `POST /api/time` with required `run_id` and `instance`, `TimeCommandAck`, `POST /api/scenario`, `POST /api/can-monitor`, `/api/runs/{run_id}/can/{summary,frames,buckets,latest,j1939/messages,exports}`, `/api/can-codecs*`, and `ErrorResponse`) and `schemas/ws-command-event.schema.json` (asynchronous WebSocket `command` event), alongside `schemas/ws-server.schema.json`, `schemas/ws-client.schema.json`, and `schemas/cli-json.schema.json`. All schemas are generated offline from `gui/server/src/vehicle_sil_gui/contracts/` and `server.route_specs()` into `build/gui-protocol/` without starting a server (`uv run python -m vehicle_sil_gui.openapi --write` / `--check`, or `--stdout [TARGET]`) and are bundled under `protocol/` in the prebuilt tools archive.

The body is one of the following commands, together with required `instance` and `run_id` and the optional `id` field described below.

| Body | Range |
|---|---|
| `{"command": "pause"}` | |
| `{"command": "resume"}` | |
| `{"command": "step", "ms": <integer>, "if_time_epoch"?: <integer>}` | `ms`: 1 to `limits.step_ms_max`; optional `if_time_epoch`: non-negative `int64` (`0` to `2^63 - 1`, i.e. `9223372036854775807`); omit to skip (`< 0` or `null` returns HTTP 400 `invalid-field`; integers `> 2^63 - 1` pass GUI HTTP validation and are refused by the launcher with `invalid-argument`) |
| `{"command": "run_until", "at_ms": <integer>, "if_time_epoch"?: <integer>}` | `at_ms`: 0 to `limits.step_ms_max`; optional `if_time_epoch`: non-negative `int64` (`0` to `2^63 - 1`, i.e. `9223372036854775807`); omit to skip (`< 0` or `null` returns HTTP 400 `invalid-field`; integers `> 2^63 - 1` pass GUI HTTP validation and are refused by the launcher with `invalid-argument`) |
| `{"command": "speed", "value": <"max" or a number>}` | Same range as `speed` |

Each body may also have `"id"`, a whole number from 0 to 2^53, plus optional `"wait"` (`true` or `false`, default `false`, omit-only) and `"wait_timeout_ms"` (1..60000 ms, default 5000 ms, omit-only; requires `wait: true`). When `wait` is omitted or `false`, the server passes the client's `id` straight to the launcher in the command line, and the launcher returns it as `id` in the `command` event that answers that line (`null` when the line had none); the response carries `{run_id, command}` without waiting for the launcher's decision. When `wait: true`, the server allocates a unique internal monotonic wire `id` (shared with `StepCoordinator` so concurrent tabs and composite steps never collide even when callers send identical `id` values or omit `id`), pre-registers a one-shot waiter before writing stdin, only unsettles variables when Runner accepts an advancing command (`step`, `run_until`, `resume`), and returns HTTP 200 `{run_id, command, decision}` where `decision` holds `{accepted, command, id, seq, reason, message, ms?, at_ms?, time_epoch?}`. Runner refusals (`epoch-mismatch`, `future-pause`, `not-paused`, `not-running`, `not-set-up`, etc.) return HTTP 200 with `decision.accepted: false`. Post-send ambiguous failures (`504 command-timeout`, `503 shutting-down`, or post-send `409 not-running` on stdin close / run end) carry `detail: {mutated: true, id, command, reason}` so clients treat the outcome as `unknown`, while pre-send refusals (`409 step-in-progress`, pre-send `409 session-changed`/`not-running` on `wait: true`) carry `detail.mutated: false`. An invalid field or explicit `null` gives 400 `invalid-field` (except `if_time_epoch > 2^63 - 1`, which passes GUI HTTP validation and is forwarded to the launcher, where the launcher refuses it with `invalid-argument`).

**Both `instance` and `run_id` are required** (non-empty strings from `api/run`, `api/session`, or WebSocket `hello`). The server checks both fields together before writing to the launcher; a mismatch, an absent run, or a run being replaced returns 409 `session-changed`. Neither field is passed to the launcher or included in the response's `command`. Missing, empty, null, or unknown fields return 400 `invalid-field`.

With `wait` omitted or set to `false`, **HTTP 200 confirms only that the server forwarded one command line to the launcher's stdin.** The following details describe this mode.

- Whether the command was accepted, and why not, arrives asynchronously in the launcher's WebSocket `event` message (`event: "command"` with `accepted`, `message`, `reason` (always `null` when `accepted` is `true`), `id`, optional `asked_run` on launcher-level refusals outside a run window, `ms` and `at_ms` for an accepted `step`, and `at_ms` for an accepted `run_until`). The `time` and `state` events show that the command took effect.
- **Pre-setup window**: immediately after `POST api/run` returns 200, `launcher_state` may still be `null` or in setup (`allowed.<cmd>.ok === false`, `reason: "not-set-up"`). Except when `launcher_state.allowed.<cmd>.reason` is `"not-running"` (which returns HTTP 409 `not-running` immediately), `POST api/time` returns HTTP 200 and the launcher queues commands until setup finishes, then emits `command` events. External callers should wait for `launcher_state.allowed.<cmd>.ok === true` (or `phase === "running"` / `holding === true`) before sending commands, or handle async `command` refusals.
- **Correlation termination and `last_command`**: if a run ends (`session.state === "ended"` or `!session.launcher.running`) right after HTTP 200, the launcher may exit after `result` without ever emitting a `command` event. Clients waiting on a WebSocket `command` event matching `event.id` must abort the wait when the run ends or on a timeout (see [examples/gui_client/time-and-stop.mjs](../../examples/gui_client/time-and-stop.mjs)). Prefer streaming WebSocket `command` events matched by `id` over polling `session.last_command`, because `last_command` keeps only the latest single command and overwrites earlier answers under concurrent commands.
- If the target matches, but the launcher cannot take a command, the response is 409 `not-running`. This includes a run that ended or is starting, closed launcher input, and a launcher state of `not-running`. The server lets the launcher answer for any other reason in `allowed`, since it may have changed.
- Even if the launcher never reads its input, the request returns within about 2 seconds (the command stays in the launcher's input).
- What the commands mean (a pause takes effect at a step boundary, stepping works only while paused and so on) is defined by the launcher (see "Stdin commands (`run --stdin-commands`)" in [docs/simulation-events.md](../../docs/simulation-events.md#stdin-commands-run---stdin-commands)).

### Adding a diagnostic to a running simulation

On a pure SIL run, choose “Check whether a diagnostic can join”. A compatible launcher lists definitions under the configuration root. Select a trusted file and check its SHA-256. Checking the definition executes its command with --describe. It leaves membership and bus occupancy unchanged. Choose one virtual CAN bus per port, even for a single option. Stop targets only the displayed connection ID and incarnation. To rejoin the same run, select the saved version and choose buses again. Editing or deleting the original file leaves that version intact. The executable and working directory are checked each time.

### Individual peer start and stop (`api/runs/<run_id>/peers/start`, `api/runs/<run_id>/peers/stop`)

When the active run's Control Server advertises `peer-control-v1` in `PingReply.features`, individual participants can be started, restarted, or stopped without ending the run. Both endpoints require `instance` matching the server and `run_id` in the path matching the current running run (`409 session-changed`, `404 not-found`, or `409 not-running` otherwise, with `detail.mutated: false`), require `variables.state == "ready"`, reject while a scenario is running before handover (`409 scenario-running`, while global `POST api/stop-session` remains available) or while `step-and-read` is active (`409 step-in-progress`), and return `409 launcher-unsupported` (`detail.mutated: false`) against launchers without `peer-control-v1`. Neither endpoint ever auto-retries or speculatively mutates `variables.peers`, `kept_inputs`, or `Recording`.

- **Start / restart (`POST api/runs/<run_id>/peers/start`)**: body `{instance, peer, keep_inputs?, reset_inputs?, initial_inputs?, timeout_ms?}` (`timeout_ms`: `1..120000`, omit-only). Returns HTTP 200 `{instance, run_id, peer, connection_id, incarnation}`.
  - **Input resolution (computed once before `StartPeer`)**: overlapping keys between `reset_inputs` and `initial_inputs`, or between `reset_inputs` and an explicit list `keep_inputs`, are rejected with `400 invalid-field`. Starting from `{}`, if `keep_inputs` is `"all"`, entries from retained GUI `kept_inputs` for `peer` are copied except keys in `reset_inputs`; if `keep_inputs` is a list of variable names, each present retained entry is included; finally explicit `initial_inputs` are overlaid. String enum names are resolved only when unambiguously present in live `variables.peers[peer]` enum metadata (`400 invalid-field` otherwise); numeric and boolean scalars are forwarded directly to Control Server `StartPeer` for authoritative C++ validation.
  - **Delayed Start common admission order**: delayed or concurrent starts follow Control Server admission order directly with no stop-state generation token, no Start-only preconditions, and no cross-tab lock — an active peer returns `409 already-active`, an in-flight peer operation returns `409 peer-op-busy` (or `503 peer-op-busy` on `RESOURCE_EXHAUSTED`), and an already-stopped peer starts normally.
- **Stop (`POST api/runs/<run_id>/peers/stop`)**: body `{instance, target: {peer, incarnation, connection_id}, timeout_ms?}` (`connection_id >= 1`, `timeout_ms`: `1..120000`, omit-only). Returns HTTP 200 `{instance, run_id, peer, connection_id, incarnation, forced}`.
  - **Pinned target and stale rejection**: stops only the exact `(peer, incarnation, connection_id)` generation. Stale or mismatched targets against an active restarted generation are rejected with `409 connection-mismatch` (`detail.mutated: false`); an already-stopped / inactive managed ECU is rejected with `409 unknown-participant` (`detail.mutated: false`); and a still-tracked child that exited at intake or is not currently `Running` in SIL Kit is rejected with `409 target-not-running` (`detail.mutated: false`), without touching `kept_inputs` or `Recording`.
- **Error mapping and ambiguous outcomes**: Control Server gRPC errors preserve exact `vehicle-sil-reason` trailing metadata (`PERMISSION_DENIED` -> `403` e.g. `admin-required`, `INVALID_ARGUMENT` -> `400 invalid-field`, `FAILED_PRECONDITION` -> `409` with `detail.mutated: true` for `handed-over`, `peer-start-failed`, `peer-start-reap-unconfirmed`, `peer-stop-failed`, `peer-stop-rejected` and `detail.mutated: false` for pre-mutation refusals such as `already-active`, `peer-op-busy`, `connection-mismatch`, `target-not-running`, `unknown-participant`, `revalidation-failed`, `scenario-running`). Post-dispatch `DEADLINE_EXCEEDED` (`504 peer-start-timeout` / `peer-stop-timeout`), `CANCELLED` (`409 peer-start-cancelled` / `peer-stop-cancelled`), and transport failures (`502 peer-start-failed` / `peer-stop-failed`) carry `detail.mutated: true` and are never automatically resent.

## Error codes (`code`)

The codes that screens look at. The names do not change (new ones may be added).

| HTTP | `code` | When |
|---|---|---|
| 400 | `invalid-json` | The body is not a valid JSON object, or contains duplicate keys within the same JSON object |
| 400 | `invalid-field` | A field has the wrong type or is out of range, or the body of `api/check` or `api/run` has a field that the request does not take (which fields: below the table) |
| 400 | `invalid-path` | `file` is not a path string relative to the root (empty, too long, `\`, NUL, `:`, unpaired surrogate) |
| 400 | `outside-root` | Absolute path, `..`, symbolic link out of the root |
| 400 | `not-a-configuration` | Not a regular `.yaml` / `.yml` file; for `api/config`, `text` of `api/check` and `api/describe`, also a path with a part that starts with `.`, or a file without `vehicle_sil_simulation` in its first 4096 bytes |
| 400 | `unknown-participant` | A name in `disable` or `manual` is not in the check result |
| 400 | `unknown-network` | `api/connections`: the file has no such network (the launcher's usage error; `detail` holds `{network, findings}`) |
| 400 | `target-not-listed` | A target of `connect` (other than `none`) of a network of the file is not usable in the last list of that network of that file, or the file has changed since (`detail` holds `{network, target}`; "Connecting a network outside" above). Example: `error-target-not-listed.json` |
| 400 | `scenario-not-listed` | `scenario` is not one of the scenarios that `api/scenarios` lists for that configuration file (no `scenarios`, a link, a file elsewhere) |
| 400 | `unsupported` | Uses a feature the launcher does not have (which: below the table) |
| 400 | `unknown-variable` | `api/write`: the participant or variable is not in the run's variable list (`detail` holds `{peer, name}`) |
| 400 | `not-writable` | `api/write`: an output variable (`detail` holds `{peer, name}`) |
| 400 | `write-refused` | `api/write`: the launcher's Control Server refused it (the message gives the reason) |
| 401 | `unauthorized` | Missing or wrong token (with `WWW-Authenticate: Bearer`) |
| 403 | `forbidden-host` | `Host` is not `127.0.0.1:<port>` |
| 403 | `forbidden-origin` | `Origin` is not the server's own (`POST` and WebSocket need `Origin`) |
| 403 | `cors-not-allowed` | `OPTIONS` (CORS is not allowed) |
| 403 | `save-disabled` | `POST api/config`, `POST api/scenario`: the server was started with `--no-save` |
| 403 | `commands-changed` | `POST api/config`: the edit changes the commands that run, they could not be compared, or the file is new, and the server was started without `--allow-command-changes` (`detail` holds `{result, commands, findings}` of the launcher's check, or `null` for a new file). Example: `error-commands-changed.json` |
| 404 | `file-not-found` | `file` is not under the root |
| 404 | `not-found` | No such API or screen file |
| 404 | `no-timeline` | `api/timeline/<run_id>`: the server has no timeline file of that run (see "Timeline of a scenario run (`api/timeline`)") |
| 405 | `method-not-allowed` | A method other than `GET` on a screen file |
| 409 | `already-running` | `api/run`, `api/prepare`: a simulation run is active; `POST api/can-monitor`: a simulation run or standalone external CAN monitor is already active |
| 409 | `can-monitor-active` | `api/run`, `api/prepare`: a standalone external CAN monitor is active; disconnect it before starting or preparing a simulation |
| 409 | `starting` | `api/run`: another `api/run` is starting a run (the launcher has not been registered yet) |
| 422 | `check-failed` | `api/run`: the check of what the run is made of did not pass, so no run was started (`detail` holds `{result, findings}`; "Check and start" above). Example: `error-check-failed.json` |
| 409 | `not-running` | `api/time`, `api/write`: no run is running |
| 409 | `not-paused` | `GET api/runs/<run_id>/snapshot`, `POST api/runs/<run_id>/step-and-read`: the target active run is currently running; pause it first |
| 409 | `snapshot-inconsistent` | `GET api/runs/<run_id>/snapshot`, `POST api/runs/<run_id>/step-and-read`: simulation time, epoch, run state, or peer schema/incarnation changed while reading the snapshot; retry at a stable pause point (on `step-and-read`, `detail` carries `StepAndReadErrorDetail` with `mutated: false` on pre-step baseline read and `mutated: true` on post-step read) |
| 409 | `snapshot-unavailable` | `GET api/runs/<run_id>/snapshot`: the run has ended and no complete final snapshot could be frozen before close (zero gRPC calls are issued after run end) |
| 409 | `future-pause` | `POST api/runs/<run_id>/step-and-read`: a future pause reservation is scheduled; relative `step_ms` is refused before writes (`detail.mutated: false`; use an explicit `run_until_ms` or clear the pause first) |
| 409 | `step-in-progress` | `POST api/runs/<run_id>/step-and-read`, `POST api/write`, and `POST api/time` (`step`, `run_until`, `resume`): another `step-and-read` operation is in progress on this run (non-queued immediate refusal, `detail.mutated: false`) |
| 409 | `write-in-progress` | `POST api/runs/<run_id>/step-and-read`: a normal `POST api/write` admission is currently in flight on this run (non-queued immediate refusal, `detail.mutated: false`; already-`queued` writes awaiting ECU application do not block stepping) |
| 409 | `interrupted` | `POST api/runs/<run_id>/step-and-read`: the coordinated step was interrupted by `pause`, `stop`, `forceStop`, run end, client disconnect, Runner command refusal (`epoch-mismatch`, `future-pause`, etc.), or an external `time_epoch` change (`detail` carries `StepAndReadErrorDetail` with `mutated`, `reason`, `operation`, `phase`, and when known `instance`, `run_id`, `time_epoch`, `time`) |
| 409 | `launcher-unsupported` | Launcher/control-server capability mismatch: for example `api/write` or `step-and-read` against a Control Server that does not advertise `bound-write-v1` or implement `WriteBound` (refused before sending any write RPC; `unrecorded_unknown` stays unchanged), or `api/run` against a launcher process lacking `expect-xl-v1` on a Vector XL run (`detail.mutated: false`) |
| 409 | `selection-stale` | `POST api/run`: the explicitly pinned Vector XL channel selection (`expect_xl`) is missing, extra, mismatched, ambiguous, or no longer matches the server's latest verified `POST api/connections` listing, or the same XL selector (kind and number) is assigned to multiple networks (refused before reservation; `detail.mutated: false`, no reservation or dispatch; list targets and select again) |
| 409 | `channel-in-use` | `POST api/run`: distinct XL selectors in the request resolve to the same 4-tuple, or one or more selected Vector XL channels are already reserved by another active or unconfirmed session (`detail.mutated: false`; no channel was reserved or dispatched) |
| 409 | `scenario-running` | `api/write`: the running run is running a scenario before handover (not written, so that the scenario result does not change). Example: `error-scenario-running.json` |
| 409 | `reset-parameters-unavailable` | `api/run` (`reset_from_current`). The previous run may have used initial parameters that cannot be replayed. Start explicitly with the intended parameters. |
| 409 | `session-changed` | `api/run` (with `if_current`), `api/stop-session`, `api/time`, and `api/write` (and `GET api/runs/<run_id>/snapshot` with `?instance=`): the server `instance` or current `run_id` does not match the targeted or expected run. No operation was started or sent. Example: `error-session-changed.json` |
| 409 | `config-changed` | `POST api/config`: the file's content no longer has `stamp`, or a new file (`stamp` `null`) is there already |
| 409 | `config-busy` | `POST api/config`: the file could not be replaced (the message says why) |
| 409 | `variables-not-ready` | `api/write`: the variable feature is not `ready` (the message includes `variables.reason` of the summary) |
| 409 | `codec-conflict` | `POST api/can-codecs/register`: an incoming definition can match the same bus and row as an existing or intra-file definition (`detail` holds `{conflicts: [{network, existing_id, existing_file, existing_definition, incoming_file, incoming_definition, reason}]}`) |
| 409 | `run-active` | `POST api/runs/<run_id>/can/exports`: the target run is still active; stop or finish the run before exporting its saved `.canlog` (`detail` holds `{run_id}`) |
| 409 | `already-exists` | `POST api/scenario`: the target scenario file already exists and `overwrite` is omitted or `false` |
| 413 | `too-large` | The body exceeds 64 KiB (of `api/check`, `POST api/config`, and `POST api/scenario`: 6 MiB + 64 KiB; of `POST api/can-codecs/register`: 8 MiB body / 4 MiB definition text; of `POST api/can-codecs/decode-batch`: 4 MiB body) |
| 413 | `text-too-large` | `api/check`, `POST api/config`, `POST api/scenario`: `text` exceeds 1 MiB as UTF-8 |
| 413 | `config-too-large` | `api/config`: the file exceeds 1 MiB |
| 415 | `unsupported-media-type` | There is a body, but not `Content-Type: application/json` |
| 422 | `config-unreadable` | `api/config`: the file is not UTF-8 text (a NUL byte, bytes that are not UTF-8) or cannot be read (also `text` of `api/check` and `api/describe`: cannot be read). `POST api/config`: the launcher cannot read the text as a configuration (`detail` holds `{result, commands, findings}`), or the text has no `vehicle_sil_simulation` in its first 4096 bytes. Example: `error-config-unreadable.json` |
| 422 | `invalid-scenario` | `POST api/scenario`: the scenario YAML is unreadable, violates the format-2 scenario YAML contract, or fails standalone launcher scenario validation (`detail` holds `{findings}` when launcher findings are available) |
| 422 | `invalid-codec` | `POST api/can-codecs/register`: YAML, DBC, or canonical JSON definition is malformed, unreadable, or uses an unsupported feature such as DBC multiplexing (`detail` includes `reason`, e.g. `"multiplexing-unsupported"`, `filename`, `message_name`, `signal_name`, `line`) |
| 422 | `export-format-error` | `POST api/runs/<run_id>/can/exports`: a frame cannot be represented in the target export format under `on_unsupported: "error"` (e.g. negative timestamp or CAN FD RTR); any staging file is deleted so no partial export is downloadable (`detail` holds `{run_id, format}`) |
| 500 | `internal` | A server bug (no example; if it happens, look at stderr) |
| 502 | `launcher-start` | The launcher cannot be started |
| 502 | `launcher-output` | `check --json` did not write a check result, `connections --json` wrote no list, or `api/run` failed to confirm `run_start`: an explicit launcher `run` refusal or single-run `serve --once` closing before `run` was sent (`detail: {mutated: false, command: "run", reason}`, e.g. `"not-sent"`), or an unconfirmed post-send launcher failure/exit before `run_start` (`detail: {mutated: true, command: "run", reason}`; the start outcome is unknown and the server does not resend `run`) |
| 502 | `write-failed` | `api/write`: the write did not reach the Control Server, or the connection broke before every target ECU queued it (once an operation number was assigned, `detail` holds `{operation, state: "sent"}`) |
| 502 | `snapshot-failed` | `GET api/runs/<run_id>/snapshot`, `POST api/runs/<run_id>/step-and-read`: the Control Server could not serve the authoritative snapshot read (unavailable, refused, or single-peer payload too large), or declared variable availability could not be projected (on `step-and-read`, `detail` carries `StepAndReadErrorDetail` with `mutated`, any assigned `operation`, and confirmed window when post-step) |
| 503 | `launcher-unusable` | The launcher cannot be used (the reason is in `launcher.problems` of `api/app`) |
| 503 | `control-credentials` | `POST api/run`: the temporary file for the run's Control Server credentials could not be created (no space, or a temporary directory that cannot be written: set `TMPDIR`); no run was started (`detail` holds `{reason: "credentials-file", mutated: false}`) |
| 503 | `check-busy` | Too many checks (and lists of `api/connections`, and saves) waiting, or waiting too long |
| 503 | `write-busy` | `api/write`: 32 writes are already in flight, or an earlier write held submission for longer than `limits.write_timeout_s`, so this write was not sent |
| 503 | `shutting-down` | The server is shutting down |
| 503 | `too-many-connections` | WebSocket connection limit (handshake response) |
| 503 | `codec-unavailable` | `POST api/can-codecs/*`: the native `vehicle_sil_can_log_c` ABI v5+ library is unavailable on this server |
| 500 | `request-file` | The temporary file that carries the request to the launcher could not be made (no space, or a temporary directory that cannot be written: set `TMPDIR`) |
| 504 | `check-timeout` | The check (or the list of `api/connections`) did not finish within the time limit (it was stopped) |
| 504 | `write-timeout` | `api/write`: the Control Server or target ECUs did not queue the write within `limits.write_timeout_s` (once an operation number was assigned, `detail` holds `{operation, state: "sent"}`). It may still take effect (do not resend) |
| 504 | `snapshot-timeout` | `GET api/runs/<run_id>/snapshot`, `POST api/runs/<run_id>/step-and-read`: the Control Server did not answer the snapshot read within the timeout (on `step-and-read`, `detail` carries `StepAndReadErrorDetail` with `mutated: false` on pre-step baseline read, `mutated: true` after side effects, and any assigned `operation`) |
| 504 | `step-timeout` | `POST api/runs/<run_id>/step-and-read`: the coordinated step did not complete within `timeout_ms` (`detail` carries `StepAndReadErrorDetail` with `mutated: false` before side effects such as pre-step baseline read, `mutated: true` after writes or time advance begin, and any assigned `operation`) |
| 504 | `command-timeout` | `POST api/time` (`wait: true`): the launcher did not emit a matching `command` event within `wait_timeout_ms` (`detail` holds `{mutated: true, id, command, reason: "command-timeout"}`; the command outcome is unknown). `POST api/run`: the launcher did not confirm `run_start` within the startup timeout (`detail` holds `{mutated: true, command: "run", reason: "command-timeout"}`; the start outcome is unknown and the server does not resend `run`) |

- `api/check` (without `text`) and `api/run` share the run-intent fields: `file`, `$schema`, `vehicle_sil_run_request`, `scenario`, `case`, `after_scenario`, `record`, `record_after_fail_ms`, `record_events`, `record_can`, `can_max_bytes`, `variant`, `params`, `disable`, `enable`, `manual`, `strict`, `connect`, `time_policy`, `speed`, `start_paused`, `stop_at_ms` and `late_tolerance_ms`; `api/run` additionally accepts GUI-only `reset_from_current`, `requires_step0`, `if_current` (`{instance, run_id}`), `peer`, `initial_inputs`, and `expect_xl` (all refused by `api/check` with 400 `invalid-field`). With `text`, `api/check` takes only `file`, `$schema`, `vehicle_sil_run_request`, `variant`, `strict` and `text`. `api/describe` takes `file` and `variant`. `POST api/config` takes `file`, `text` and `stamp` (`stamp` is required, and may be `null`). `POST api/scenario` takes `file`, `text` and optional `overwrite`. `api/connections` takes `file` and `network`. Any other field (a misspelled one, or a key of the launcher's side) and any `null` give 400 `invalid-field`, and the message names every unknown field and the fields the request takes, so that a field is never ignored without notice.
- Fields covered by `invalid-field`: `speed`, `start_paused`, `stop_at_ms`, `late_tolerance_ms`, `if_current` (on `api/run`, and disallowed on `api/check`), `after_scenario` (also `"pause"` without `scenario` or together with `stop_at_ms`), `record`, `record_after_fail_ms`, `record_events`, `record_can`, `can_max_bytes`, `variant`, `params`, `enable`, `strict`, `connect`, `time_policy`, `network`, `force`, `disable`, `manual` (also the same name twice), `command`, `ms`, `at_ms`, `value`, `id`, `if_time_epoch`, `wait`, `wait_timeout_ms`, `run_id` and `instance` of `api/stop-session`, `api/time`, and `api/write`, `writes`, `at_ms` and `late` of `api/write`, and values that do not fit the variable's type or range. For a variable value, `detail` holds `{peer, name}`.
- Case of `unsupported`: `POST api/can-monitor` when the launcher lacks `can-monitor`. (The server also refuses to start with a launcher that lacks `control-server` or `initial-control-v1`.) (The server requires `time-commands`, `stdin-run-until`, `state`, `speed`, `start-paused`, `scenario` and `manual-participants` when it starts, so `api/time` has no such case.)

The example files. The GUI server's tests check the other codes.

| File | Contents |
|---|---|
| `error-already-running.json`, `error-check-failed.json`, `error-commands-changed.json`, `error-config-unreadable.json`, `error-not-writable.json`, `error-scenario-not-listed.json`, `error-scenario-running.json`, `error-session-changed.json`, `error-target-not-listed.json` | HTTP errors |
| `error-invalid-watch.json` | WebSocket `error` |
| `stop.json`, `stop-force.json`, `stop-ended.json` | Stop responses |
| `time.json` | Time command response |

## WebSocket (`ws`)

### Authentication message

After connecting, first send `{"type": "auth", "token": "...", "instance": "...", "run_id": "<id>", "after_stream_seq": <n>}`. When the server was started with `--no-auth`, it does not wait for `auth` and sends `hello` and `synced` immediately: any `auth` message (including reconnect delta-resume fields `instance`, `run_id`, and `after_stream_seq`) is ignored, and `hello.replay.after_stream_seq` is always `null` (full buffered replay).

| Field | Contents |
|---|---|
| `token` | The token from the URL the server printed |
| `instance`, `run_id`, `after_stream_seq` | Send these only when reconnecting to the same server instance and run, to tell what stream position you already have. A value that does not match the current instance and run counts as absent |

### Close codes and the connection limit

| What happened | What the server does |
|---|---|
| Wrong token | `error` (`code: unauthorized`), then close code 4401 (reason text `unauthorized`) |
| No `auth` within 5 seconds | Close code 4401 without an `error` (reason text `auth-timeout`) |
| The server shuts down | Close code 1001 |
| A handshake while 32 authenticated connections exist | 503 `too-many-connections` |
| The 32 slots filled up between the handshake and authentication | Close code 1013 (reason text `too-many-connections`) |
| More than 16 unauthenticated connections | Closes the oldest unauthenticated connection with close code 1013 (reason text `too-many-unauthenticated`) |

- The 16 unauthenticated connections are counted separately from the 32 authenticated ones.
- A screen closed with 1013 reconnects.
- JavaScript in a browser cannot see the reason for a rejection at the handshake (`Host`, `Origin`, `too-many-connections`); it sees 1006. When the handshake fails, a screen calls `GET api/app` once to find the reason.

### Messages after authentication

After authentication, the server sends, in this order:

1. `hello`: `instance`, `stream_seq`, `session` (the summary, or `null`), `allowed` (the same as `session.allowed` when there is a run; with no run, what the server accepts), `replay` (`after_stream_seq`: where the replay starts; `null` means from the beginning), `runtime` (`{mode, state, config, reason, message}`), optional `can_monitor` (`CanMonitorSummary | null`: populated when a standalone external CAN monitor is the active CAN source), `timelines` (the list of retained `RetainedTimelineSummary` entries, oldest first), and optional `features` (server capability strings, currently including `"sample-provenance-v1"`). The screen rebuilds its state from this summary.
2. `dropped` (if any): the number of log lines after `after_stream_seq` that the server cannot send because it no longer keeps them (per source).
3. `event`: the kept log lines after `after_stream_seq`, in `stream_seq` and `seq` order.
4. `synced`: `{stream_seq, run_id, last_seq}`. The end of the replay.
5. From then on, as things happen: `event`, `session`, `allowed`, `runtime`, `error`, `dropped`, `resync`, `variables`, `values`, `operation`, `availability`, `can_status`, `can_frames`.

If `instance` or `run_id` differs from the current instance and the `id` of the `hello` summary, or `after_stream_seq` does not belong to the current session, the replay starts from the beginning (`replay.after_stream_seq` is `null`).

After authentication, a screen can send variable `watch` and `unwatch` messages ("ECU variables" below) as well as `watch_can` and `unwatch_can` messages ("Live CAN trace" below). A JSON object whose `type` is not a string gets an `error` (`code: invalid-message`); an unknown `type` is skipped. Either way, the connection stays open.

### Message types

| `type` | Contents | Example |
|---|---|---|
| `hello` | Item 1 above | The first message of `ws-*.json` |
| `event` | `{stream_seq, run_id, event}`. The launcher event as is (after the server checked its shape) | `ws-pass.json`, `ws-log-dropped.json`, `ws-time.json` (time commands), `ws-late.json` (lateness) |
| `synced` | `{stream_seq, run_id, last_seq}` | `ws-pass.json` |
| `session` | `{stream_seq, session, timelines?}` (the summary; `timelines` is included on `state: "ended"` frames and omitted on intermediate running frames) | `ws-pass.json` |
| `allowed` | `{stream_seq, run_id, allowed}`. What the server accepts changed, and no `session` follows to carry it ("What the server accepts (`allowed`)" below). `run_id` is the id of the current run, or `null` | `ws-allowed.json` |
| `runtime` | `{stream_seq, runtime}`. Persistent launcher state (`mode`, `state`, `config`, `reason`, `message`) changed | — |
| `error` | `{stream_seq, run_id, code, message, detail}`. Something the server noticed ("The `code` of `error` messages" below). Also kept in `problems` of the summary | `ws-bad-lines.json` |
| `dropped` | `{run_id, reason, log, at_least, events}`. Counts of what was not sent to this screen (outside `stream_seq`) | `ws-dropped.json`, `ws-slow-client.json` |
| `resync` | `{reason, message}`. The screen receives too slowly, and even notifications that must not be dropped overflowed. Right after this, the server sends everything again from `hello` | `ws-resync.json` |
| `variables` | `{stream_seq, run_id, variables}`. The state or list of that run's variable feature (same shape as `variables` in the summary) | `ws-variables.json`, `ws-variables-failed.json` |
| `values` | `{watch_id, run_id, sim_ms, sim_ns, time_epoch, paused, holding?, peers}`. The last values of the watched variables ("ECU variables" below; outside `stream_seq`) | `ws-variables.json` |
| `operation` | `{stream_seq, run_id, seq, state, done, peers}`. The result of a write changed ("ECU variables" below). Sent to every connection, never dropped | `ws-variables.json` |
| `availability` | `{stream_seq, run_id, peers}`. Whether the ECUs use their variables changed ("ECU variables" below). Sent to every connection | `ws-availability.json` ("Availability" below) |
| `can_status` | `{stream_seq, run_id, can, monitor?}`. Live CAN trace state or network list changed ("Live CAN trace" below; optional `monitor` carries `CanMonitorMeta` for a standalone external CAN monitor). Sent to every connection | `ws-can.json` |
| `can_frames` | `{run_id, networks, frames, dropped, client_dropped, latest_seq, has_more}`. Throttled live CAN frame batch for connections that sent `watch_can` ("Live CAN trace" below; outside `stream_seq`) | `ws-can.json` |

The server sends `session` at these times:

- When a run starts, and when a stop is requested.
- When a run ends (`launcher.running` is `false` and `state` is `ended`; after the launcher's last event).
- When the launcher stops writing anything (when `launcher.silent_s` changes), and when it starts writing again.

The server sends `variables` right after a run starts (immediately after that `session` notification) and whenever it changes. Every ordered notification on the WebSocket stream carries a monotonic `stream_seq` within the server `instance`, so `session`, `event`, `allowed`, `runtime`, `variables`, `availability`, `operation`, `can_status` and `error` share one total order without separate per-channel revision counters. **Replay `stream_seq` ordering (`hello` → replay → `synced`)**: `hello.stream_seq` is the current server head, whereas replayed `event` messages sent between `hello` and `synced` carry their older historical `stream_seq` values (monotonically increasing within the replay, and often lower than `hello.stream_seq`). Live monotonic ordering resumes from `synced.stream_seq` (which is `>= hello.stream_seq`); clients must not discard replayed events for having `stream_seq < hello.stream_seq`. `dropped`, `resync`, delayed `values`, and delayed `can_frames` notifications are outside `stream_seq` (`values` carries `{watch_id, run_id}`; `can_frames` carries `{run_id, networks, frames, dropped, client_dropped, latest_seq, has_more}`). A later complete variable snapshot includes the current availability; a delta replaces only its named peers.

The fields of `dropped` (the numbers in `ws-slow-client.json` are examples). A screen shows "N lines dropped here" at that position in that source's log.

| Field | Contents |
|---|---|
| `log` | Number of log lines per source. The counts of `log_dropped` events that were not sent are added to their source |
| `at_least` | Sources whose count is only a lower bound (more may have been dropped) |
| `events` | Number of other events |
| `reason` | `not-kept`: the server no longer keeps them (before the replay). `slow-client`: the screen receives too slowly, and the server dropped them from what it was to send |

Source names are the same as in `log` of the summary (sources from the 65th on are `*`).

### Slow connections

For a screen that receives slowly, the server does the following, in order:

1. Drops log lines, `log_dropped` and unknown events (`dropped`).
2. Collapses `time` and `state` events into the last one of each, and drops `heartbeat` without counting.
3. Only if it still cannot catch up: `resync`.

`values` is built from the latest values when it is sent (the queue has room for one per watch; values are not stored while they cannot be sent). `variables`, `operation`, `availability` and `can_status` are never dropped. An ECU that switches the availability of its variables in every step sends at most one `availability` notification per short time (about 20 a second), so a screen that cannot read even those reaches `resync`.

Live CAN trace frames (`can_frames`) are also isolated from slow clients outside `stream_seq`: launcher `can_status`, `can_batch`, and `can_dropped` events are ingested into the server's bounded CAN trace ring buffer rather than broadcast as generic `event` messages, and `can_frames` is built lazily from that shared ring buffer only when a `watch_can` subscriber's send queue is ready (keeping only an O(1) sequence cursor per connection). If a watching client cannot keep up, frames already evicted from the server ring buffer are counted in `dropped.buffer` while `client_dropped` counts only surviving kept frames skipped by that client's backlog cap (`limits.can.ws_batch_frames * 8`), keeping `client_dropped` disjoint from `dropped.buffer` and never triggering `resync`.

### The `code` of `error` messages

Notifications from the server.

| `code` | Meaning |
|---|---|
| `unauthorized` | Authentication error |
| `invalid-message` | What the screen sent is not a JSON object with a `type` |
| `invalid-watch`, `too-many-watches` | The shape or range of a `watch` or `watch_can` is wrong; the connection's variable watches exceed the limit |
| `launcher-output` | The launcher wrote a line that is not an event |
| `bad-event` | A field of a known event has the wrong type, or the server could not relay the event |
| `line-too-long` | A line exceeds the limit (16 MiB). It is discarded |
| `seq-gap`, `seq-order` | `seq` skipped, or went back |
| `events-format` | `vehicle_sil_events` in `hello` differs from the version this server reads |
| `launcher-stderr` | A line the launcher wrote to stderr |
| `kept-limit` | The amount kept exceeded its limit, so the summary holds only part |
| `no-result` | The launcher exited without writing `result` (`detail.exit_code`) |
| `output-left-open` | The launcher exited, but a process it started keeps its output open, so the server stopped reading the rest |
| `stop-not-delivered` | The stop command could not be written to the launcher's stdin |
| `stop-escalated` | During server shutdown, the configured stop timeout expired or a second signal interrupted the wait, so the server asked the launcher to stop with a signal |
| `launcher-silent` | The launcher process is running but has written no line for longer than `--silent-after` (default 5 seconds) before its result |

- `unauthorized`: `run_id` is `null`. The connection is then closed with 4401.
- `invalid-message`: `run_id` is `null`. Sent only to that connection; the connection stays open.
- `invalid-watch`, `too-many-watches`: `run_id` is `null`; for `watch`, `detail.id` holds the watch id (for `watch_can`, `detail` is `null`). Sent only to that connection; the connection stays open.
- `launcher-output`: a line that is not a JSON object, has no `event`, or whose `seq` is not an integer from 0 to 2^53. Lines that contain a non-finite number such as `1e999` also go here.
- `bad-event`: includes a `t_ms` that is not an integer from 0 to 2^53, a `count` or `sources` value of `log_dropped` that is not a number, a `rev` of `state` that is not an integer from 0 to 2^53 or an `allowed` that is not an object, and an `id` of `command` that is neither `null` nor an integer from 0 to 2^53. The event is discarded (neither relayed nor applied to the summary).
- `launcher-stderr`: the first 20 lines are sent at once. After that, only the last 30 lines are sent, when the run ends. If lines were dropped in between, one message comes before them (`detail.skipped`: the number of dropped lines).
- `kept-limit`: `detail.what` is `check`, `result`, `findings`, `participants`, `state`, or the kind of an event that exceeded 4 KiB (`phase`, `time`, `registry`, `command`, `participant`). An event that exceeds 4 KiB keeps its required fields ("Limits" below), gets as many of the other fields as fit, and lists the names of the fields that did not fit in `omitted_fields`. Notified once per kind.
- `launcher-silent`: the launcher writes a `heartbeat` every second, so it may be stuck. Sent once each time it falls silent (`detail.seconds`). While the silence lasts, `launcher.silent_s` in the summary grows; it returns to `null` when the launcher writes again.

## Summary (`session`)

| Field | Contents |
|---|---|
| `id` | The run identifier (an opaque string formatted as `"<instance>-<n>"`, one per run started on the server; compare for equality only) |
| `run_t0_ms` | Baseline launcher `t_ms` at the start of the run (`0` on cold runs) |
| `file`, `speed` | Configuration file and requested speed at the start (other start options such as `disable`, `manual`, and `start_paused` live in `intent`) |
| `started_at`, `ended_at` | Times (UTC, ISO 8601). `ended_at` is `null` until the run ends |
| `state` | `running` or `ended` |
| `launcher` | `{pid, running, exit_code, signal, silent_s, mode, process_alive}` |
| `stop` | The stop the server asked the launcher for: `none`, `requested` (stop in order), `forced` (stop without waiting) |
| `phase` | The phase of the last `phase` event (`null` if none yet) |
| `last_seq`, `last_t_ms` | `seq` and `t_ms` of the last event received |
| `time` | The last `time` event (as is; `null` if none) |
| `check` | `check` of the `check` event (the whole check result; `null` if none yet) |
| `stop_at_ms` | The checked stop time when the full check exceeded the retention limit or its event line was skipped for size. If the line is skipped, the value comes from the check of the same request before launch. `null` means no stop time. Omitted when the check fits or the value is unknown |
| `registry` | The last `registry` event without `event`, `seq` and `t_ms` (`null` if none) |
| `participants` | The current state of each participant (in the order they first appeared) |
| `participants_omitted` | Number of participant events not kept because the limit (256 participants) was exceeded |
| `findings`, `findings_omitted` | `finding` events (without `event`, `seq` and `t_ms`), and the number not kept because the limit was exceeded |
| `last_command` | The last `command` event without `event` and `t_ms` (`null` if none) |
| `launcher_state` | The last `state` event of the launcher without `event` and `t_ms` (what the launcher accepts now; `null` if none yet). Only the last is kept |
| `allowed` | What this server accepts now: `{start, stop, force, save}` ("What the server accepts (`allowed`)" below) |
| `result` | `result` of the `result` event (`null` if none) |
| `variables` | The state of the ECU variable feature, the variables of each participant, recent operations ("ECU variables" below) |
| `log` | `{kept, dropped}` per source: the number of lines the server keeps and the number it dropped |
| `problems`, `problems_omitted` | The server's notifications (`{code, message, detail}`, as in `error`) in the order they happened, and the number not kept because the limit was exceeded |
| `scenario` | The progress of the scenario run (`scenario` of `api/run`). `null` for a run without a scenario ("Scenarios" below) |
| `timeline_url` | Top-level URL where the server serves the run's timeline file (`api/timeline/<run_id>`), set once the run ends with a recorded timeline — both for scenario runs and for manual runs with `record`, `record_events: true`, or `record_can: true`; `null` until available or for runs without a timeline |
| `intent` | Run options used to start this session (`{}` if none; keys such as `variant`, `scenario`, `case`, `after_scenario`, `record`, `record_after_fail_ms`, `record_events`, `record_can`, `params`, `disable`, `enable`, `manual`, `strict`, `connect`, `time_policy`, `speed`, `start_paused`, `stop_at_ms`, `late_tolerance_ms`), with `scenario` preserved as the GUI API root-relative path so clients can re-run via `POST api/run` with `{"file": session.file, ...session.intent}` |
| `can` | Live CAN trace capture summary (`{state, reason, networks, total_frames, kept_frames, oldest_seq, latest_seq, dropped}`; "Live CAN trace" below) |

Notes on the fields:

- **What was requested at the start**: `intent.manual` holds only what `api/run` requested (`manual: true` in the configuration file is in `check`). A `speed` of `null` means no speed was requested; the current speed is `launcher_state.speed`.
- **`state`**: `ended` means the run has finished and its output has been read to the end (or cut off with `output-left-open`). In one-shot (`cold`) mode, `api/session` may show `launcher.running: false` together with `state: running` for up to 2 seconds between process exit and output end; in persistent (`hot`) mode, `ended` arrives with `launcher.running: false` while `launcher.process_alive` stays `true` when the launcher remains ready for the next run.
- **`launcher`**: `running` tells whether the run is still active on its launcher (decides whether the run can be stopped; turns `false` when the run ends, even when a persistent launcher process stays alive for the next run). `mode` is `"hot"` for a persistent `serve` launcher or `"cold"` for a one-shot launcher, and `process_alive` tells whether the underlying launcher process is still alive. When the launcher exits, `exit_code` is set (if it ended by a signal, `null`, with the signal number in `signal`; POSIX only). `silent_s` is the number of seconds a running launcher has written nothing (updated only past `--silent-after`, at each multiple of it; `null` once it writes).
- **`time`**: virtual time `sim_ms`, actual speed `actual_speed`, and the lateness figures `late_steps`, `max_late_ms`, `slipped_ms` and `late_ms`. A screen opened midway learns the current time from this; whether the run is paused, where, and the speed set, are in `launcher_state` (`paused`, `paused_at_ms`, `speed`). While the run is paused, `time` can be from before the pause (an earlier `sim_ms` for up to one look of the launcher, and the `actual_speed` and `late_ms` from before it).
- **`check`**: includes `required`, `enabled` and `variables` of each participant.
- **`last_command`**: `seq`, `command`, `source`, `accepted`, `message`, `reason`, `id`, `ms` and `at_ms` of an accepted `step`, and `at_ms` of an accepted `run_until` (`event`, `t_ms`, `run` and `asked_run` are stripped from `last_command`, though `asked_run` appears on launcher-level refused `command` events over WebSocket). `seq` tells a new answer from the same answer as before. `last_command` keeps only the latest single command and overwrites earlier answers under concurrent commands. A launcher before `state` writes no `reason` and `id`.
- **`launcher_state`**: the launcher's `state` event as it wrote it (see "`state`" in [docs/simulation-events.md](../../docs/simulation-events.md)) with its `seq`: `rev`, `phase`, `paused`, `paused_at_ms` (where it is paused), `speed`, `stop`, `scenario`, `handed_over` (boolean, `false` until a scenario passes and hands over to manual control), `scenario_over_at_ms` (virtual time in ms at handover, or `null`), `allowed` (what the launcher accepts: `pause`, `resume`, `step`, `speed`, `run_until`, `stop`, `write`, each `{ok, reason, message, caution}`) and so on. The server does not change it. `rev` goes up with each change, so a screen tells a newer one from the same one sent again. It is the answer of the launcher at the moment it wrote it: `ok` says that the launcher would accept the command, not that it would change anything. Events after `state` (a `command`, a `time`) may be newer. The `state` event also comes as an `event` message; the summary holds only the last, so a screen opened later reads it from the summary and the earlier ones are not replayed. A launcher without the feature `state` writes none, and the field is `null`.
- **`omitted_fields`**: `time`, `registry`, `last_command` and each element of `participants` have an array `omitted_fields` with the names of the fields that were too large to keep. For a participant, a name disappears when a later event brings that field (example: `ws-large-fields.json`).
- **`variables`**: present in the `hello` summary and in HTTP responses. **The summary in a `session` notification does not have this field.** It is large and rarely changes, so it comes in a `variables` notification when it changes. On a `session` notification for the same run, the client keeps using its local value. Right after a `session` notification for another run, that run's `variables` notification arrives.
- **`log`**: dropped lines are the lines the server dropped instead of keeping, and the lines the launcher could not write because its reader was slow (the latter are `sources` of `log_dropped`). A `log_dropped` event is kept at the position where it arrived in the log of each source it names. A screen that reconnects receives it at the same position, and each event is sent only once. The screen shows "N lines dropped here" there.

Each element of `participants` merges, per name, the fields of the `participant` events (without `event`, `seq` and `t_ms`): `name`, `state`, `pid`, `exit_code`, `signal` and others.

- The `reason` of `failed` remains even if `ended` comes later.
- The launcher's `control_link` events (the state of the connection of the API that reads and writes variables) are merged into that participant's `control_link` field, as an object of the event's fields without `name` (such as `{"state", "variables"}`; `state` keeps the launcher's values) (example: `ws-control-trouble.json`).
- `required` and `enabled` are in `check`.
- When a `stop_requested` event arrives for a participant, the server sets `stop_requested: true` on it and keeps it in later states. This tells an exit after a stop request from a failure.

If the launcher exits without writing `result`, the summary has `launcher.running: false` with `exit_code`, `state: ended`, and the notification `no-result`.

## What the server accepts (`allowed`)

`allowed` is `{start, stop, force, save}`. Each of the four is `{ok, reason, message}`, and `save` also has `caution`: `ok` says whether the server would take the request now, `reason` is a code (`null` when `ok`), and `message` is one English sentence for a person (`null` when `ok`). As with error `code` in "Versioning and compatibility", `message` wording is not stable and may change; programs branch on `reason` (and `caution.code`). It is in `session` (the summary), in the `allowed` message, and, so that it is also there when there is no run, at the top of `hello` and of the answer of `api/session`. A screen can enable a button from `ok` and show `message`, without a table of its own. `api/run` that is sent anyway answers with the same code as the error of `start` (409 `already-running`, `starting`, and `can-monitor-active`, 503 `shutting-down` and `launcher-unusable`). `api/stop-session` answers 200 `{instance, run_id}` or 409 `session-changed`. `POST api/config` sent anyway answers 403 `save-disabled` or 503 `shutting-down`.

| Field | `reason` | When |
|---|---|---|
| `start` | `shutting-down` | The server is ending |
| | `already-running` | A run is running (its output is not yet read to the end), including the run that has just been registered while its `api/run` has not answered |
| | `starting` | A run is starting (`api/run` has not answered) and no run is running |
| | `can-monitor-active` | A standalone external CAN monitor is active; disconnect it before preparing or starting a managed simulation run |
| | `launcher-unusable` | The launcher that was found cannot be used (`launcher.problems` of `api/app`). It is as the last probe found it |
| `stop` | `shutting-down` | The server is ending, and stops the run itself |
| | `starting` | A run is starting (`api/run` has not answered); `api/stop-session` rejects requests with `409 session-changed` until the new run is identified |
| | `not-running` | There is no run that has a launcher running |
| | `already-stopping` | A stop was already asked for (`stop` is `requested` or `forced`) |
| `force` | `shutting-down`, `starting`, `not-running` | As for `stop` |
| | `already-forced` | The stop was already forced |
| `save` | `shutting-down` | The server is ending |
| | `save-disabled` | The server was started with `--no-save` |

- `caution` of `save` is `null`, or `{code, message}` when the server saves but there is something to know first (the same shape as `caution` of the launcher's `allowed`). Its one code is `command-changes-allowed`: the server was started with `--allow-command-changes`, so it saves an edit that changes the commands that run, and new files. A screen shows the message near its save button. Whether one edit is saved is decided per request (`POST api/config`), not in `allowed`.

- Only the first reason that holds is given, in the order of the table. While a run is starting, `stop` and `force` have `ok: false` with `reason: "starting"`: wait until `api/run` returns `{instance, run_id}` before calling `api/stop-session` ("Stop (`api/stop-session`)").
- What the launcher accepts (pause, step, speed, writes) is not here: it is `allowed` of `launcher_state`, as the launcher wrote it. `ok` there means the launcher would accept the command, not that it would change anything (a `pause` is `ok` while paused).
- **When it is sent**: `allowed` goes out with each `session` message, as it is at that moment. When it changes and no `session` message follows to carry that change, the server sends the `allowed` message instead: a start begins (`starting`), a start fails and `start` is `ok` again, and the server begins to end (`shutting-down`). It does not send the `allowed` message when a `session` message carries the change (a run is registered, a stop is requested, the run ends). The `allowed` message is small, carries `stream_seq`, and is never dropped for a slow connection. A reader that does not know the message type ignores it (see "Versioning and compatibility"), and then still has `allowed` from `hello`, `api/session` and each summary.
- With no run there is no summary, and `allowed` of `hello`, `api/session` and the `allowed` message is all there is.
- A new code may be added; the meaning of a code does not change.

## ECU variables

The GUI server starts only with gRPC, matching generated stubs and a launcher whose `features` have `control-server` and `initial-control-v1`. It connects to the launcher's Control Server for each run and reads and writes the variables the ECUs declared. Without a run there is no summary (`session` is `null`), and the client library reports `run_id: null` with state `unknown`. Examples: `ws-variables.json` (list, watch, write before the start, stepping, end) and `ws-variables-failed.json` (cannot connect).

### State and list (`variables` in the summary, the `variables` notification)

`{"state", "reason", "initial", "peers", "peers_omitted", "variables_omitted", "operations", "operations_from_seq", "operations_open_omitted"}`

| Field | Contents |
|---|---|
| `state` | The state of the variable feature (table below). Values may be added |
| `reason` | The reason for `connecting` and `failed` (human-readable text, not localized; `null` if none) |
| `initial` | Authoritative startup catalog proof derived from the launcher's `StartCatalog`: `{"state": "pending"}`, `{"state": "ready"}`, or `{"state": "failed", "code", "peer", "reason"}` (strict; missing or malformed `initial` is a protocol error) |
| `peers` | `[{"name", "connected", "step0_eligible", "incarnation", "connection_id", "variables": [...]}]`. The participants the Control Server knows (also those without variables) |
| `peers[].step0_eligible` | Required boolean: `true` only when this participant is an enabled required controllable ECU eligible for Step-0 initial parameters (`false` for optional, uncontrolled, or ineligible participants) |
| `peers[].incarnation` | Boot incarnation string published by the Control Server (non-empty when connected) |
| `peers[].connection_id` | Monotonic Control Server connection identifier (integer `>= 1` when connected) |
| `peers[].variables[]` | `{"name", "type", "role", "writable", "builtin", "unit", "min", "max", "step", "description", "enum", "availability"}` |
| `peers_omitted`, `variables_omitted` | Numbers of participants and variables left out because a limit was exceeded |
| `operations` | Operations (`operation` below without `type`, `stream_seq` and `run_id`; in the order the server first saw them) |
| `operations_from_seq` | Every operation with this number (`seq`) or higher that the server receives is in `operations` (0 means every operation the server saw). The operations of a scenario's own writes never reach the server (see `operation` below) |
| `operations_open_omitted` | Number of open operations the server could not keep (normally 0) |

| `state` | Meaning |
|---|---|
| `connecting` | Trying to connect to the Control Server (also while reconnecting after a disconnection) |
| `ready` | Variables can be read and written |
| `failed` | Could not connect, or was refused |
| `ended` | The run ended. The last values read remain |

- A run whose ECUs declare no variables is `ready` with empty lists. A reader does not take an unknown `state` (such as `off` from version 5) as `ready`.
- For `ended`, `reason` is set only if the connection dropped before the run ended (the values may be older than the end).
- `peers[].connected` tells whether that ECU is connected now. `peers[].step0_eligible` tells whether that ECU is a required controllable target eligible for Step-0 initial parameters (optional, disabled, or non-controllable participants have `step0_eligible: false` even when connected and visible).
- `initial` carries startup catalog proof for fresh run starts without invalidating post-start displays if a peer reconnects later. When `initial.state` is `"failed"`, `initial.code` is strictly one of `missing-agent`, `not-confirmed`, `incompatible`, `ended`, `catalog-limit`, `catalog-invalid`, `connection-changed`, or `protocol` (`peer` is a non-empty participant name or `null`; `reason` is text or `null`).
- `type` is `bool`, `integer`, `real` or `enum`.
- `role` is `input` (writable during the run), `parameter` (writable only before the first step) or `output` (read-only). `writable` means `role` is not `output`.
- `builtin` is `true` for variables vehicle-sil adds (`ecu.connected`, `peer.*`, `j1939.*`, `can.*`, `lin.*`, `eth.*`), and `false` for variables the ECU application declared (matching `participants[].variables[].builtin` in the check result).
- `min`, `max` and `step` (a hint for the editing increment) are numbers or `null`.
- `enum` is `[{"name", "value"}]` when `type` is `enum`, otherwise `null`.
- `availability` is whether the ECU uses the variable now: `unknown`, `active` or `inactive` ("Availability" below).
- `operations` holds every open operation the server keeps and the last 32 operations. It serves screens opened midway and screens that reconnect.
- The list changes each time a participant connects, so `variables` notifications collect changes over a short time and send them together.

A client waiting for the result of an operation tells, from the summary in `hello` (or `api/session`) after reconnecting, what happened:

| In `operations`? | Number | State |
|---|---|---|
| Yes | | That state. If open, an `operation` notification follows later |
| No | `operations_from_seq` or higher | It has not arrived yet |
| No | Below `operations_from_seq` | It completed while disconnected, and its result (the `operation` notification) will not arrive |

The last row holds when `operations_open_omitted` is 0. When it is 1 or more, it is not even known whether the operation completed. The library treats this last case as `no-answer`.

### Availability (`availability` of a variable, the `availability` notification)

An ECU can say while it runs whether it uses each of its variables now, for example once it has read its configuration in its first steps (see "Availability of a variable" in [docs/control-api.md](../../docs/control-api.md#availability-of-a-variable)). A screen can show a variable that is not in use differently, greyed out for example. The availability is information only: a variable is written, read and watched in the same way whatever its availability.

| `availability` | Meaning |
|---|---|
| `unknown` | The ECU has not decided yet (usually in its first steps). Show the variable as usual |
| `active` | In use. Every variable that does not report its availability is `active` |
| `inactive` | Not in use in the present set-up of the ECU |

- `availability` of a variable in the summary is its state now. The summary in `hello` after a reconnection has the states of that moment.
- The `availability` notification is `{"type": "availability", "stream_seq", "run_id", "peers": {"<participant>": {"<variable>": "<state>", ...}}}`. Of each participant whose states changed, it holds the state of every variable that reports its availability, and replaces what came before for that participant. Changes over a short time are sent together, to every connection, whether it watches variables or not.
- It comes after the `variables` notification (or the `hello`) that lists those variables. Participants and variables that a limit leaves out of the summary are not in it.
- A participant that leaves the simulation, and a lost connection to the Control Server, do not change the states: they stay what the ECU said last (`peers[].connected` and `state` tell of the connection). A new process of the participant starts from the states its variables declare.

### Values (`watch`, `unwatch`, `values`)

After authentication, a screen sends:

- `{"type": "watch", "id": <integer from 0 to 2^53>, "variables": "all" or [{"peer", "name"}, ...], "period_ms": <integer>}`: starts receiving the values of variables.
- `{"type": "unwatch", "id": <id>}`: stops (an unknown `id` does nothing).

| `watch` field | Contents |
|---|---|
| `id` | The number of the watch within the connection. Sending the same `id` again replaces it |
| `variables` | `"all"` or the variables by name. Up to `limits.watch_variables` (2000) names |
| `period_ms` | From `limits.watch_period_ms_min` (20) to `limits.watch_period_ms_max` (if omitted, the minimum) |

- Each connection can have up to `limits.watches` (16) watches. Watches beyond that, and watches of the wrong shape, get an `error` (`invalid-watch`, `too-many-watches`); the connection stays open.
- **A message can be up to 256 KiB. If a screen sends a larger message, the server closes the connection without an `error` (close code 1009).** If you list many long names, check the size before sending; if it is too large, ask for `"all"` or split the watch (the library switches to `"all"`). Sending the same message again gets the connection closed again.
- When the connection drops, all its watches are gone (send them again after reconnecting).
- A watch continues across runs. Nothing arrives while there is no run, while the variable state is neither `ready` nor `ended`, or for variables the current run does not have (only for those). Naming a variable the current run does not have is not an error (you can watch before the run).

The server sends `{"type": "values", "watch_id", "run_id", "sim_ms", "sim_ns", "time_epoch", "paused", "holding"?, "peers": {"<peer>": {"sample_ms", "sample_ns"?, "sample_connection_id"?, "sample_seq"?, "values": {"<name>": <value>}}}}`.

**When values arrive**

- Once right after the watch, then every `period_ms`, **only when something changed since the last one sent** (the step at which values were read advanced, or `sim_ms` or `paused` changed). While paused, nothing arrives unless a value changes.
- When a run starts, when the variable state or list changes (the `variables` notification), and when a run ends, values are sent without waiting for `period_ms`.
- The `values` of a run arrive after that run's `variables` notification (or `hello`).
- When a run ends (including sub-second `--speed max` runs), the launcher retains each participant's final committed snapshot across disconnect for a bounded end-of-run drain, and the GUI server queues the final `values` frame (`paused` is `false`) to active `watch` subscribers **before** sending `variables` with `state: "ended"`. A watch started after the end also receives the retained final values once.

**Shape of the values**

- `sample_ms` is the virtual time of the step in which that participant's values were read.
- `sample_connection_id` (optional non-negative integer; advertised via `"sample-provenance-v1"` in `features` of `GET api/app` and WebSocket `hello`) is the Control Server `connection_id` of the connection from which that cached sample was acquired (`0` when unattributed or from a disconnected sample). It stays pinned to the acquisition connection and is never backfilled with a newer `variables.peers[].connection_id` after a same-incarnation reconnect.
- Values: bool as a boolean, integers and enums as numbers, reals as numbers; non-finite reals (NaN, infinity) are `null`. Integers above 2^53 may not be exact as JSON numbers.
- A participant whose values have never been read is not in `peers`.
- Values are "the last values", not the full series (in a fast simulation, the values of the steps in between do not arrive). The server reads from the launcher only the values of watched participants, at the requested rate. The server keeps no history; a screen that needs one keeps it.

**`paused` and `sim_ms`**

`paused`, `sim_ms` and the values come from **a single read**. The server reads the values and virtual time of the watched participants with one call to the Control Server (`GetSnapshot`; see "Read time and values together (`snapshot()`)" in [docs/control-api.md](../../docs/control-api.md#read-time-and-values-together-snapshot)) and sets `paused` from the flag in that response (`consistent`).

| `paused` | Simulation | Values | `sim_ms` |
|---|---|---|---|
| `true` | Paused at `sim_ms` | The values at that time. A screen can show them as "the values at the paused time" | The paused time |
| `false` | Running, ended, or advanced during the read | The last values | The virtual time read together with the values |

- When `true`, the values of every step that started before `sim_ns` (`sim_ms`) are included, no value of a step after `sim_ns` is, and every watched participant shares the exact same `(sim_ns, time_epoch, holding)` read point.
- When `false`, if every watched participant has been read at the same `(sim_ns, time_epoch, holding)`, those fields reflect that read (values are not older than `sim_ns`). If no read has completed for any watched participant, or watched participants were read at different `(sim_ns, time_epoch, holding)` points, the frame is unconfirmed: `sim_ms`, `sim_ns`, and `time_epoch` are `null`, `paused` is `false`, and `holding` is omitted (the server never backfills session time onto unread or mixed frames).
- While paused before the first step (`start_paused`), `sim_ms` is 0, `sim_ns` is 0, `time_epoch` is the read epoch, `paused` is `true`, `holding` is `true` (omitted once the simulation has started running or when not paused), and `peers` is empty.

Whether the values of a step that starts exactly at `sim_ms` are included is not defined (they may arrive later while paused). If they arrive, another notification comes with the same `sim_ms`, `paused` `true`, and different values. While paused, the server reads again at the longer of the watch's `period_ms` and about 0.25 seconds. For a watch with a long period, this comes correspondingly later. The per-participant `sample_ms` tells whether they are included.

When `paused` becomes `true`, and when it changes back to `false`:

- **Assumption (from the Control Server)**: this holds as long as the ECU sends its values from within its steps. ECUs built with `ecu_main` do. If the assumption breaks, the launcher issues the warning `control-link-late-values`, and values may be missing even when `true`.
- "The values of a step" are the last values the ECU read before that time.
- There is no guarantee for the values of a participant that runs in real time (not on simulation time); `paused` is decided without looking at its values.
- The values of a disconnected participant stay at their last values (see `connected` in `variables`).
- **Read with separate calls**: when the participants of one watch are read with separate calls (because watches with different periods look at the same participant), `paused` is `true` only if every participant was read as paused at the same time and every later read was paused at that time too.
- **When resume or step was sent with `api/time`**: the server stops treating the values read so far as "the values at the paused time", and decides again from what it reads at the watch's next period. A notification arrives at that period if something changed since the last one sent. If the launcher has not yet received the command, the read still shows it paused at the same time, so no `false` notification arrives.
- **When another client asked the Control Server directly to resume or step**: the values at the paused time stay as the last notification until the server learns that time has moved past the paused time or the run has ended, either by its next read or from a time notification (from the Control Server about every 0.1 seconds). Once it learns that, a `false` notification arrives at the watch's next period, even if the values cannot be read.

When reading does not go well:

- **The response does not fit the limit**: if the values of the watched participants do not fit the limit of one Control Server response (4 MiB), the server splits the participants of the call that did not fit into halves and reads them separately (with a warning in the server log). If every call answers that it is paused at the same time, `paused` is still `true`.
- **One participant exceeds the limit**: if the values of one participant alone exceed the limit, the server does not read them (warning in the log; until that participant is replaced by another process or its variables change). `paused` stays `false` for watches that include that participant.
- **Reads keep failing**: if reading values fails 3 times in a row (the Control Server does not answer before its deadline, for example), a `variables` notification arrives with the state still `ready` and the reason in `reason` (the values are the last ones read). When reading works again, `reason` returns to `null`.

### Writes (`api/write`, `operation`)

`POST api/write` `{"run_id": <run id>, "instance": <server instance>, "writes": {"<peer>": {"<name>": <value>}}, "targets": {"<peer>": {"incarnation": <string>, "connection_id": <integer>}}, "at_ms": <integer>, "late": "reject" | "apply"}` → `{"run_id", "operation", "all_queued", "operation_record"?}`

| Field | Contents |
|---|---|
| `run_id` (required) | The id of the run to write to (`id` of the summary) |
| `instance` (required) | The server `instance` from `api/app`, `hello` or `api/run`; if different, returns 409 `session-changed` |
| `writes` | Values that match the variables' types. Up to `limits.writes_per_request` (256) per request |
| `targets` (required) | Per-peer target identity `{incarnation, connection_id}` captured at operation-creation time (keys must match `writes` exactly; non-empty `incarnation`, integer `connection_id >= 1`; zero fallback by peer name) |
| `at_ms` | The virtual time to apply at (0 to `limits.write_at_ms_max`). If omitted or `null`, the next step |
| `late` | What to do if the step for that time has already run when the write arrives: `reject` (default) or `apply` |

- **`run_id` and `instance`**: both fields are required (missing, empty, or non-string returns 400 `invalid-field`). If `instance` differs from the current server's `instance`, or `run_id` differs from the id of the running run, the server rejects the request with 409 `session-changed` and writes nothing. This keeps a write made while looking at one run or server process from being written after a transition. When rejected, look at the variables of the current run before writing again.
- **`targets`**: required on every `POST api/write` (and on `POST api/runs/<run_id>/step-and-read` whenever `writes` is present, omitted otherwise) with keys matching `writes` exactly. Clients capture `{incarnation, connection_id}` from `variables.peers[]` at operation-creation time and do not silently rebind to a newer generation before sending. The server forwards caller-supplied targets to the Control Server without name-only fallback; if one peer restarted or reconnected while a sibling peer stayed on the same target, the valid sibling peer proceeds normally while the stale peer settles as `invalid` (`applied_writes: 0`, zero delivery to the newer generation).
- **Values in `writes`**: `bool` is `true` / `false`; `integer` is a signed 64-bit integer (`-2^63` to `2^63 - 1`)—**use integer notation**, because floating-point notation (e.g. `1.0`, `1e20`) is accepted only for exact integers within `±2^53` (`±9007199254740992`) and otherwise rejected with 400 `invalid-field`; `real` a finite number; `enum` the value of an item (a number) or its name (a string). If `min` and `max` exist, the value must be within them (inclusive).
- The server checks the writes against the variable list and rejects any that do not fit with 400 (`invalid-field`, `unknown-variable`, `not-writable`). If even one does not fit, none is sent.
- **`at_ms`**: the write is applied in the first step that starts at or after that time. Passing `at_ms: null` is treated the same as omitting `at_ms` (apply at the next step) on both `POST api/write` and `POST api/runs/<run_id>/step-and-read` (on `step-and-read`, `at_ms: null` does not trigger the non-empty `writes` requirement). By contrast, `late` is omit-only (explicit `null` returns 400 `invalid-field`), and `run_until`'s `at_ms` on `POST api/time` is required and non-null.
- **`late`**: with `reject`, the write is not applied and the result is `late`. With `apply`, it is applied in the next step and `late` in the result is `true`.
- The writes of one request are applied together, per participant, in the same step. Requests are registered with the launcher in the order they arrive, while waiting for each ECU's queue acknowledgement runs in parallel so one unresponsive ECU does not block writes to other ECUs.
- The response returns once every target ECU has left `sent` (`queued` or settled; `WAIT_FOR_QUEUED`). Whether it was applied arrives in an `operation` notification, which may arrive before the response.
- `all_queued` is true when every target is known to be `queued` or `applied` at reply time. `operation_record` (optional) carries the server's `OperationRecord` snapshot (`{seq, state, done, peers}`) at reply time when still tracked (omitted when unavailable, e.g., evicted from history), so clients preserve per-ECU receipt/rejection diagnostics regardless of whether HTTP or WebSocket `operation` arrives first (merging monotonically without rewinding newer WebSocket state). Receipt (`all_queued: true` plus a valid `operation` sequence number) confirms queueing only; application happens at the target ECU's first step. When `all_queued` is false, `operation` is missing, or the reply is lost, some targets may already have queued the write: do not auto-resume, auto-resend, or auto-stop—inspect the run state and `operation`, stop the run, and start a new run.
- Concurrent time commands from another browser tab or external client during Step-0 parameter staging are not atomically serialized against staging and are outside this guarantee.

Writes while paused:

- Writes made while paused before the first step (`start_paused`) are applied in the step at time 0 (`parameter` can be written too).
- To write after pausing, set `at_ms` later than the paused time. Some ECUs have already run the step at that time (a launcher rule: [docs/control-api.md](../../docs/control-api.md)).
- A write for the paused time itself (or earlier) becomes `queued` first and ends as `late` at the ECU's next step (with `late: "apply"`, it is applied in that step).

`{"type": "operation", "stream_seq", "run_id", "seq", "state", "done", "peers": {"<peer>": {"state", "applied_at_ms", "late", "reason", "applied_writes", "failed_write"}}}`

The per-participant `state`:

| `state` | Final? | Meaning |
|---|---|---|
| `sent` | No | The launcher sent it to the ECU |
| `queued` | No | The ECU received it |
| `disconnected` | No | |
| `applied` | Yes | Applied in the step at `applied_at_ms` |
| `late` | Yes | |
| `rejected` | Yes | The ECU's setter failed |
| `cancelled` | Yes | The simulation ended before the write finished (`applied_writes`: `0` when confirmed not applied, a positive integer for a known applied prefix, or `null` when unknown; `failed_write` is `null`) |
| `invalid` | Yes | The ECU refused it: a `parameter` after the first step, for example (the reason is in `reason`) |
| `busy` | Yes | |
| `unknown` | Yes | Unknown whether it was applied |

- `applied_writes` and `failed_write` are the Control Server's `TargetResult` values, passed on as they are: how many of the participant's writes took effect (from the first) and the position (from 0) of the write `reason` is about. The participant's writes are those of the `api/write` request for it, in the order given. `null` when not known or not said—including `cancelled` operations whose applied count could not be determined (never treat `null` as `0`, and never assume `cancelled` applied zero writes without `applied_writes === 0`; see "When a write is applied" in [docs/control-api.md](../../docs/control-api.md#when-a-write-is-applied)).
- The overall `state`: while in progress, `sent` (some ECU has not received it yet) or `queued`. Once final (`done` is `true`), it is the participants' state if they all agree, otherwise `mixed`. A final operation does not change.
- Each time the state changes, the server sends it to every connection (operations that other clients wrote directly to the Control Server arrive too). The operations of a scenario's own writes do not arrive: the GUI server does not receive them from the Control Server.
- `operation` is never dropped, even for a slow connection. But if that connection's queue overflows and a `resync` (sending everything again from `hello`) happens, only the operations in `operations` of the summary (the open ones and the last 32) arrive again. Results of operations that completed before that do not reach that connection (`operations_from_seq` of the summary tells which).
- An operation that has not completed by the end of the run is completed by the server as `unknown` (`reason`: `the run ended before the result came`) and sent.
- When there are more than 256 open operations and the server could not keep the old ones (`operations_open_omitted` in the summary), a change to such an operation is still sent as `operation` if it arrives. If the run ends without the operation completing, `unknown` is sent at the end (with empty `peers`).
- A write that the launcher received at the moment the run ended gets its number in the response and is completed and sent as `unknown`.
- Operations that completed while the connection between the GUI server and the Control Server was down, and changes the Control Server could not deliver to the GUI server, are read again and sent on reconnection (or when the server learns that delivery failed).

## Live CAN trace

When a run is started with `record_can: true` and the launcher supports `can-live` (see [docs/simulation-events.md](../../docs/simulation-events.md)), the GUI server ingests the launcher's `can_status`, `can_batch`, and `can_dropped` events into a bounded per-run ring buffer instead of broadcasting raw `can_batch` / `can_dropped` lines as generic `event` messages. Example: `ws-can.json`.

### Status (`session.can`, `can_status`)

`session.can` (in `hello`, `session`, and `api/session`), `can_monitor.can` (in `hello` and `api/can-monitor`), and `{"type": "can_status", "stream_seq", "run_id", "can", "monitor"?}` share the same `CanSummary` shape:

`{"state", "reason", "networks", "total_frames", "kept_frames", "oldest_seq", "latest_seq", "ring_log_backed", "dropped"}`

| Field | Contents |
|---|---|
| `state` | `"off"`, `"waiting"`, `"recording"`, or `"ended"` |
| `reason` | Non-null only when `state` is `"off"`: `"not-requested"`, `"unsupported"` (launcher lacks `can-live`), or `"no-can-networks"` |
| `networks` | Ordered list of CAN network names indexed by `net_idx` in `can_frames` |
| `total_frames` | Total frames observed during this run or external monitor session (`kept_frames + dropped.total`, matching `GET api/runs/<run_id>/can/summary`'s `retention.total_frames` for simulation runs) |
| `kept_frames` | Number of frames currently retained in the server ring buffer |
| `oldest_seq` | Lowest `frame_seq` still retained in the server ring buffer (`null` when `kept_frames` is 0) |
| `latest_seq` | Highest `frame_seq` assigned in this run (`0` before any frame) |
| `ring_log_backed` | `true` when the launcher reported a positive C++ `CanRingLog` byte budget on `can_status` (so `dropped.buffer` reflects only bounded WS-tail eviction while full history stays in `CanRingLog`/`.canlog`); `false` otherwise |
| `dropped` | `{total, queue, stream, untimed, buffer, by_network}` (`total` counts timed frames dropped — `queue`, `stream`, `buffer`, or canonical sequence gaps, excluding `untimed` — matching `retention.dropped_frames`; `by_network` maps network name to `{total, queue, stream, untimed, buffer}` for networks with `total > 0` or `untimed > 0`) |

- `dropped.queue`: frames overwritten in the launcher's fixed capture ring.
- `dropped.stream`: frames dropped from `can_batch` by the launcher because its reader was slow.
- `dropped.untimed`: frames rejected by the launcher because SIL Kit delivered `timestamp < 0`.
- `dropped.buffer`: frames dropped or evicted by the GUI server's bounded ring buffer (`limits.can.max_frames`, `limits.can.max_frames_per_network`, `limits.can.max_bytes`).
- `can_status` is ordered on `stream_seq` and broadcast to every authenticated connection whenever `state`, `reason`, or `networks` changes (on `can_status` events and on the first `can_batch` transition from `"waiting"` to `"recording"`).

### Streaming frames (`watch_can`, `unwatch_can`, `can_frames`)

A WebSocket connection opts in after authentication:

- `{"type": "watch_can", "after_seq": <integer >= 0>, "period_ms": <integer >= 1>, "run_id": <string | null>}`: starts or updates CAN frame streaming (`after_seq` defaults to `0`; `period_ms` defaults to `limits.can.ws_period_ms_default`, `100`, and is clamped to `limits.can.ws_period_ms_min`–`limits.can.ws_period_ms_max`, `50`–`5000`; when optional `run_id` does not match the current session id, `after_seq` resets to `0`). Invalid shapes or types return `error` (`code: invalid-watch`, `detail: null`) and keep the connection open.
- `{"type": "unwatch_can"}`: stops CAN frame streaming on this connection (no-op if not watching).
- Like variable watches, `watch_can` persists across runs on the same WebSocket connection (resetting its cursor to `0` when the run changes) and is cleared when the connection closes.

For watching connections, the server sends `{"type": "can_frames", "run_id", "networks", "frames", "dropped", "client_dropped", "kept_frames", "oldest_seq", "latest_seq", "has_more"}` (outside `stream_seq`):

| Field | Contents |
|---|---|
| `run_id` | Run identifier for this batch |
| `networks` | Network name table matching `net_idx` in `frames` |
| `frames` | Array of compact 7-element tuples `[frame_seq, at_ms, net_idx, id, flags, dlc, data_hex]` (up to `limits.can.ws_batch_frames` frames) |
| `dropped` | Server/launcher drop counts (same shape as `session.can.dropped`) |
| `client_dropped` | Surviving kept frames skipped for this slow WebSocket connection because its backlog exceeded `limits.can.ws_batch_frames * 8` |
| `kept_frames` | Exact number of frames currently retained in the server live-tail ring buffer |
| `oldest_seq` | Exact lowest `frame_seq` currently retained in the server live-tail ring buffer (`null` when `kept_frames` is 0) |
| `latest_seq` | Highest `frame_seq` assigned on the server for this run |
| `has_more` | `true` when additional kept frames remain beyond this batch |

Each tuple `[frame_seq, at_ms, net_idx, id, flags, dlc, data_hex]` contains: `frame_seq` (1-based monotonic server sequence within the run), `at_ms` (finite virtual time in ms, or `null`), `net_idx` (0-based index into `networks`), `id` (raw 11-bit or 29-bit CAN arbitration ID), `flags` (bitmask: `1` extended, `2` RTR, `4` CAN FD), `dlc` (`0`–`15`), and `data_hex` (uppercase hex payload, `""` for RTR or zero length).

- **Slow-client isolation**: `can_frames` is outside `stream_seq` and is rendered lazily from the shared ring buffer only when the connection's send queue is ready, holding only an O(1) cursor per watcher so slow readers never copy frames or trigger `resync`.
- **`client_dropped` semantics**: if a connection's cursor falls behind `oldest_seq - 1`, it advances past frames already evicted from the server ring (which are already counted in `dropped.buffer`). Only surviving kept frames still present in the ring beyond the per-client backlog cap (`limits.can.ws_batch_frames * 8`, default `4096`) are skipped and counted in `client_dropped`, so `client_dropped` and `dropped.buffer` are strictly disjoint and never double-count.

### Querying CAN history (`api/runs/<run_id>/can/*`)

The first four read-only CAN query endpoints share one normalized response model across three backing sources, selected automatically per request: (1) live Control Server gRPC (`GetCanSummary`, `QueryCanFrames`, `GetCanBuckets`, `GetCanLatest`) against the launcher's C++ `CanRingLog` while the run is active, (2) the persisted sibling `.canlog` v1 binary file once the run finishes (kept alongside the timeline up to `--keep-runs`), or (3) the in-memory `CanTraceStore` live tail / inline `Timeline` JSON fallback when gRPC and `.canlog` are unavailable.

The two J1939 reconstruction endpoints (`GET api/runs/<run_id>/can/j1939/messages` and `GET api/runs/<run_id>/can/j1939/messages/<seq>`) are backed strictly by the C++ `TransferSniffer` reconstruction engine via live Control Server gRPC (`QueryCanJ1939Messages`, `GetCanJ1939MessageDetail`) or cached `.canlog` C ABI v4 (no Python TP fallback); runs without a live gRPC ring or `.canlog` sidecar return `400 unsupported`, transient live gRPC failures or run-teardown handoff windows before `.canlog` registration return `503 unavailable` (`detail.reason`: `"grpc-unavailable"` or `"closing"`), and unknown runs / standalone external monitors return `404 not-found`.

| Endpoint | Query parameters | Response shape |
|---|---|---|
| `GET api/runs/<run_id>/can/summary` | None | `{format, retention, networks}` (`retention`: `available`, `recording`, `closed`, `clean_close`, `max_bytes`, `retained_bytes`, `chunk_count`, `total_frames`, `retained_frames`, `dropped_frames`, `untimed_dropped`, `oldest_seq`, `latest_seq`, `oldest_at_ns`, `latest_at_ns`, `oldest_ms`, `latest_ms`; `networks`: per-network `total_frames`, `dropped_frames`, `untimed_dropped`, `dropped_from_*`, `dropped_before_*`) |
| `GET api/runs/<run_id>/can/frames` | Optional `network` (repeatable), `can_id` (repeatable, decimal or `0x` hex), `can_id_prefix` (hex prefix matching numeric exact, zero-padded display prefix, or unpadded hex prefix), `extended`, `rtr`, `fd`, `pgn` (repeatable), `sa` (repeatable), `da` (repeatable), `da_kind` (`specific`\|`global`\|`none`), `from_ns`/`from_ms`, `to_ns`/`to_ms`, `direction` (`forward`\|`backward`), `after_seq`, `before_seq`, `limit` (`0..2000`, default `500`), `scan_limit_chunks` (`1..256`, default `64`), `decode` (`none`\|`summary`, default `none`) | `{retention, networks, items, has_more, scan_limited, cursor_seq, scanned_chunks, skipped_chunks, total_chunks_in_range, requested_evicted, codec_revision?}` (`items[]`: `{seq, at_ns, at_ms, network, id, id_hex, extended, dlc, data, rtr, fd, j1939, decode?}`, always ascending `seq`; `codec_revision` and `decode` are included when `decode=summary`) |
| `GET api/runs/<run_id>/can/buckets` | Same filter parameters plus `bucket_count` (`1..500`, default `120`), `scan_limit_chunks`, `after_seq` | `{retention, from_ns, to_ns, from_ms, to_ms, buckets, approximate, complete, cursor_seq}` (`buckets[]`: `{from_ns, to_ns, from_ms, to_ms, count, first_seq, last_seq}`) |
| `GET api/runs/<run_id>/can/latest` | Optional `max_keys` (`1..65536`, default `4096`), `decode` (`none`\|`summary`, default `none`) | `{retention, entries, overflow, codec_revision?}` (`entries[]`: `{latest, prev_data, prev_dlc, count, last_interval_ms, last_at_ms, decode?}` in first-seen `(network, extended, id)` order; `overflow` counts frames skipped from untracked IDs once `max_keys` is reached while tracked IDs continue updating; `codec_revision` and `entries[].latest.decode` are included when `decode=summary`) |
| `GET api/runs/<run_id>/can/j1939/messages` | Optional `network`, `pgn`, `pgn_prefix`, `sa`, `da`, `da_kind` (`specific`\|`global`\|`none`), `transport` (`single`\|`bam`\|`rts_cts`), `status` (`complete`\|`in_progress`\|`incomplete`\|`aborted_by_sender`\|`aborted_by_receiver`\|`timed_out`\|`replaced`\|`lost`\|`refused`\|`evicted`\|`orphan`), `from_ns`/`from_ms`, `to_ns`/`to_ms`, `direction` (`forward`\|`backward`), `after_at_ns`/`after_seq`, `before_at_ns`/`before_seq`, `limit` (`0..2000`, default `500`), `scan_limit_chunks` (`1..256`, default `64`), `decode` (`none`\|`summary`, default `none`) | `{retention, networks, items, has_more, scan_limited, cursor_at_ns, cursor_seq, scanned_chunks, skipped_chunks, total_chunks_in_range, requested_evicted, skipped_non_j1939_frames, codec_revision?}` (`items[]` in strictly ascending `(at_ns, first_seq)` order; non-complete rows always carry empty `data` and `length: 0`; `codec_revision` and `items[].decode` are included when `decode=summary`) |
| `GET api/runs/<run_id>/can/j1939/messages/<seq>` | None (`seq` = 1-based canonical `first_seq`) | `{retention, networks, found, evicted, partial_frames_evicted, message, frames}` (`frames[]`: `{frame, role, tp_seq, retransmit, conflicting, bad_packet, from_responder, direction}` in chronological recorded order) |

### Saved CAN log ASC export (`api/runs/<run_id>/can/exports`)

Completed runs with an ownership-verified `.canlog` sidecar can be exported to Vector ASC (`.asc`) in two phases so clients receive the finalized count, source-gap, and conversion-loss report before streaming the file with exact `Content-Length` (preventing mid-stream silent truncation and large browser memory buffering):

| Endpoint | Request | Response |
|---|---|---|
| `POST api/runs/<run_id>/can/exports` | Optional JSON body (`CanExportCreateRequest`): `{format?: "asc", networks?, can_ids?, extended?, rtr?, fd?, pgns?, sas?, das?, da_kind?, from_ns?, to_ns?, from_ms?, to_ms?, on_unsupported?: "error" \| "skip"}` | `{instance, run_id, export_id, filename, size_bytes, api_download_path, download_url, scope, report}` (`report` mirrors `ExportReport.to_dict()` without `source_path` or `output_path`) |
| `GET api/runs/<run_id>/can/exports/<export_id>` | Bearer-authenticated download | `text/plain; charset=utf-8` streamed via `FileResponse` with exact `Content-Length`, `Content-Disposition: attachment; filename="<safe>.asc"`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff` |
| `GET can-exports/<ticket>/<filename>` | Capability URL (no bearer header; checked by Host/Origin guard, constant-time ticket match, and exact safe ASCII filename match) | Same `FileResponse` attachment headers for native `<a download>` browser streaming |

- **Refusals and staging bounds**: active runs return `409 run-active`; inline timelines or runs without `.canlog` return `400 unsupported` (`detail.reason`: `"inline-timeline"` or `"no-can-log"`); unknown runs or expired/evicted exports return `404 not-found`; mutually exclusive `from_ns`/`from_ms` or inverted bounds return `400 invalid-field`; unrepresentable frames under `on_unsupported: "error"` return `422 export-format-error` and delete any staging file immediately. Staged exports are held in a bounded temporary store (up to 8 entries, 512 MiB total, 120 s TTL, LRU eviction) and unlinked on server shutdown.

### Standalone external CAN monitor (`api/can-monitor`)

When the launcher advertises the `can-monitor` feature, clients can attach a passive standalone CAN monitor (`vehicle_sil_launch monitor`) to a local external SIL Kit registry without starting a simulation run:

| Endpoint | Request body | Response |
|---|---|---|
| `GET api/can-monitor` | — | `{instance, monitor}` (`CanMonitorSummary \| null`) |
| `POST api/can-monitor` | `{registry_uri, networks, participant_name?}` | `{instance, monitor}` (`CanMonitorSummary`) |
| `POST api/can-monitor/stop` | `{}` (optional / empty body allowed) | `{instance, monitor}` (`CanMonitorSummary \| null`) |

- **Request validation (`POST api/can-monitor`)**: `registry_uri` accepts a loopback `silkit://<loopback-host>:<port>` URI (`1`–`65535`) or a loopback shorthand (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`, or `:<port>`, normalized to `silkit://127.0.0.1:<port>`, `silkit://localhost:<port>`, or `silkit://[::1]:<port>`), and rejects `0.0.0.0`, `[::]`, non-loopback hosts, other schemes, userinfo, paths, queries, fragments, and control characters; `networks` must contain `1`–`32` unique non-empty strings without control characters; optional `participant_name` (omit-only, non-empty string without control characters). Invalid values or unknown fields return `400 invalid-field`.
- **Mutual exclusion (`409 already-running` / `409 can-monitor-active`)**: `POST api/can-monitor` returns `409 already-running` if a simulation run or another standalone external monitor is already active. Conversely, `POST api/run` and `POST api/prepare` return `409 can-monitor-active` (and `allowed.start` has `ok: false`, `reason: "can-monitor-active"`) while an external monitor is active.
- **Feature gate (`400 unsupported`)**: `POST api/can-monitor` returns `400 unsupported` when the configured launcher does not advertise `"can-monitor"` in `version --json`.
- **Summary and WebSocket notifications**: `CanMonitorMeta` is `{id, registry_uri, networks, participant_name, state, error}` (`id`: `"can-monitor-<n>"`, `state`: `"connecting" | "recording" | "ended" | "failed"`, `error`: string or `null`), and `CanMonitorSummary` adds `can` (`CanSummary`). State changes broadcast `can_status` with `run_id: monitor.id`, `can`, and `monitor: CanMonitorMeta`; `hello` carries `can_monitor: CanMonitorSummary | null` when the external monitor is the active (or most recently started) CAN source. Subscribed `watch_can` clients receive `can_frames` from the active source with `run_id` set to the monitor's `id`, and untimed external frames arrive with `at_ms: null` in the 7-element frame tuple.
- **Graceful stop**: `POST api/can-monitor/stop` sends `{"command":"stop"}` + stdin EOF to `vehicle_sil_launch monitor` with bounded signal/process-group termination fallback and is idempotent when no monitor is active.

### Runtime CAN/J1939 signal codecs (`api/can-codecs*`)

The GUI server holds a server-scoped, network-keyed C++ `vehicle_sil::can_codec::CodecRegistry` (via `vehicle_sil_can_log_c` ABI v5+) that persists across Run switches and decodes selected rows uniformly across Live runs, `.canlog` replays, external passive monitors, and browser-loaded `.timeline.json` degraded views.

| Endpoint | Request | Response |
|---|---|---|
| `GET api/can-codecs` | Optional query `network` | `{instance, available, reason, codec_revision, networks, items, sync_warnings}` (`CanCodecInfo`: `{id, network, filename, format, source_kind, origin, file, message_count, raw_count, j1939_count}`; `origin` is `"config"` or `"user"`) |
| `POST api/can-codecs/register` | `{network, file, format?, mode?}` or `{network, filename, text, format?, mode?}` | `{instance, codec_revision, codec, warnings}` |
| `POST api/can-codecs/unregister` | Exactly one of `{id}`, `{network}`, or `{all: true}` | `{instance, codec_revision, removed_ids}` |
| `POST api/can-codecs/decode` | `{kind: "raw", network, can_id, extended, rtr?, data}` or `{kind: "j1939", network, pgn, sa, da?, transport?, status?, expected_length?, data}` | `{codec_revision, kind, network, matched, status, transfer_status, source_id, filename, definition, payload_length, expected_length, reason, signals}` |
| `POST api/can-codecs/decode-batch` | `{items: [...], max_signals?: 1..64}` (0..2,000 `CanCodecDecodeRequest` items, default `max_signals: 6`, 4 MiB body limit) | `{codec_revision, items: [CanRowDecodeSummary \| null, ...]}` (1:1 in input order via single-C-ABI `decode_summary_batch`) |

- **Format and security**: Workspace `file` paths are restricted to regular `.yaml`, `.yml`, `.dbc`, and `.json` files under `--root` without hidden `.` segments or symlink escapes (`400 invalid-path`/`outside-root`, `404 file-not-found`). Text and file size are capped at 4 MiB (`413 too-large`). DBC files accept UTF-8 or Windows-1252; YAML and JSON require UTF-8.
- **Conflict and multiplexing errors**: Overlapping definitions on the same bus fail atomically with `409 codec-conflict` naming both files and definitions in `detail.conflicts`. Unsupported DBC multiplexing (`M`/`m0`/`m1`/`m0M`/`SG_MUL_VAL_`) fails with `422 invalid-codec` and `detail.reason == "multiplexing-unsupported"`.
- **64-bit precision and J1939 TP**: All 64-bit raw integer fields (`raw`, `raw_min`, `raw_max`) in `signals[]` are strings. Non-complete J1939 transfers (`status != "complete"`) return `status: "transfer_incomplete"`, `transfer_status`, and `signals: []`. See [docs/j1939-codec.md](../../docs/j1939-codec.md#runtime-signal-decoding-yaml-dbc-python-sdk-and-gui-rest-api) for the full contract.
- **Configuration codec sync and revision fence**: `codec_revision` (`>= 0`) increments monotonically whenever the server's active codec registry changes. After saved-file `api/check`, `api/describe`, `POST api/config`, and `api/run`, the server syncs `networks[].codecs` from `check --json` into the registry with `origin: "config"`, fingerprinting each entry by `(network, rel_path, mtime_ns, size_bytes, dbc_mode)` so unchanged codecs cause zero churn. Switching configurations removes stale `"config"` codecs while preserving `"user"` codecs; explicitly unregistering a `"config"` codec suppresses re-syncing that file until the configuration switches or the user registers it manually; and invalid paths, conflicts with `"user"` codecs, or malformed codec files are reported in `sync_warnings` (`{network, file, code, message}`) without blocking check or run.

## Scenarios

The API for using the launcher's `run --scenario` and `check --scenario` ([docs/scenario.md](../../docs/scenario.md)) from a screen. The launcher needs the feature `request` (as for every request of this server). Examples: `scenarios.json`, `check-scenario.json`, `ws-scenario.json`, `error-scenario-not-listed.json`, `error-scenario-running.json`.

### Scenario list (`api/scenarios`)

`GET api/scenarios?file=<configuration file>` returns the `.yaml` and `.yml` files directly inside `scenarios` next to the configuration file by default, or inside the root-relative directories listed under `paths.scenarios` in `vehicle-sil.yaml` (`vehicle_sil_project: 2`) at `--root` when present (sorted by name per directory; up to 200 in total). `file` goes through the same checks as for `api/check`.

| Field | Contents |
|---|---|
| `directory` | That directory (relative to the root) |
| `found` | Whether the directory exists |
| `scenarios` | `[{path, name, title, size}]` (`path` relative to the root; `title` is the `name:` the file gives the scenario, `null` when it has none) |

- Not listed: names that start with `.`, subdirectories, anything that is not a regular file (including symbolic links), names that contain `:` or `\`, names longer than 255 characters.
- If `scenarios` or a directory above it (under the root) is a symbolic link, `found` is `false`.

### Saving a scenario (`POST api/scenario`)

`POST api/scenario {file, text, overwrite?}` validates and atomically writes `text` (UTF-8, at most 1 MiB) to a root-relative scenario path `scenarios/<relative>.yaml` (`.yaml` only, confined strictly to `scenarios/` or `scenarios/...` under `--root` with no `..`, hidden `.` segments, symlinked directories, or symlinked target files). With `--no-save`, the server returns `403 save-disabled`. When the target file already exists and `overwrite` is omitted or `false`, it returns `409 already-exists`. Before touching `--root`, the server validates `text` against the format-2 YAML 1.2 Core scenario contract (`vehicle_sil_scenario: 2`) and standalone launcher `check --json` validation (`422 invalid-scenario` on syntax, timing, parameter, template, or points-file errors, leaving zero partial files or directories). On success it writes via a temporary sibling file and atomic replace and returns `{file, stamp}` (SHA-256 hex digest).

### `scenario` and `after_scenario` in check and run

If `scenario` of `api/check` and `api/run` is omitted, there is no scenario (`null` gives 400 `invalid-field`).

- The value must be one of the `path`s that `api/scenarios` returns for that configuration file (the server builds the list again to check). Anything else gives 400 `scenario-not-listed`.
- The server writes it into the request file as `scenario`, relative to the directory of the configuration file (the launcher reads a relative `scenario` of a request file from there): `scenarios/throttle.yaml` for `simulation.yaml` and for `sub/simulation.yaml` alike.
- `scenario` in the `api/check` response is the scenario that was passed.
- Optional `after_scenario` (`"stop"` or `"pause"`, default `"stop"` when omitted) chooses what happens when the scenario completes with `passed`. `"pause"` requires `scenario` to be set and `stop_at_ms` to be omitted (400 `invalid-field` otherwise). When `"pause"` is used and the scenario passes, the launcher emits `state` with `handed_over: true` and `scenario_over_at_ms`, pauses at that virtual time on the same run (even at `speed: "max"`) until `step` or `resume`, and lifts the `scenario-running` refusal (`launcher_state.allowed.write.ok: true`). Failed, stopped, `stop_at_ms`, or incomplete runs never hand over (`handed_over` stays `false`).
- Optional `record_after_fail_ms` (integer `1`–`600000`, omitted = off) keeps advancing virtual time and recording sampled signals on the timeline for the requested duration after a normal scenario assertion or wait-timeout failure without sending further scenario writes.
- Optional `record_events` (boolean, omitted/`false` = off) records bounded virtual-timestamped structured ECU events (`Ecu::log()` / `control::Agent::log()`) in the timeline file's `events` array. Raw `stdout`/`stderr` pipes are never placed on the virtual-time axis.
- Optional `record_can` (boolean, omitted/`false` = off) opts in to bounded passive CAN observation on configured `can` networks, with optional `can_max_bytes` (integer `65536..4294967296`, default `67108864` = 64 MiB; requires `record_can: true`) sizing the C++ CAN ring buffer and sibling `.canlog` file. In `POST api/run`, when the launcher supports `can-live`, the GUI server streams live `can_status` updates and opt-in `can_frames` batches ("Live CAN trace" above) with or without a timeline; runs that write a timeline (scenario runs, or manual runs with `record`, `record_events: true`, or `record_can: true`) also write bounded virtual-timestamped frames to `can_frames` and `limits.can_*` in the timeline file alongside the full sibling `.canlog` ring log. Grounded virtual timestamps apply to time-synchronized virtual-time participants; frames arriving with `timestamp < 0` (such as before step 0) are dropped and counted in `dropped.untimed` (live) and `limits.can_dropped[].untimed_dropped` (timeline), whereas once virtual time is running (`t >= 0`), SIL Kit stamps unsynchronized/bridge senders with the controller's step time.

What you can do while a scenario runs:

| Action | Handling |
|---|---|
| Start paused (`start_paused: true`) | the launcher refuses it: 422 `check-failed` (`api/run`), a `usage` result (`api/check`) |
| Read variables | Possible |
| `api/write` | Rejected with 409 `scenario-running` until a passed handover (`handed_over: true`) |
| Time commands (`api/time`) and stop | Same as for a normal run |

- The server always adds `--control` (the launcher also rejects writes during replay, and unlocks them after a passed handover).
- Time commands and stop are written to the launcher's stdin. This is separate from `Pause`, `Step`, `SetSpeed` and the other calls that the Control Server refuses from clients while a scenario runs; the launcher accepts them.

### Scenario events and summary

- `scenario_step` events (`running` when a step starts, and when its result is decided) arrive as the launcher wrote them (one whose `index` is not an integer of 1 or more, or whose `status` is not a string, is a `bad-event`).
- Step findings (`scenario-failed` and others) are `finding`s that have the scenario's `file` and `line`.
- The `simulation` of the result of a run stopped by a scenario is `ended` (the presence of `scenario` in the result tells it from an `ended` caused by a participant).

`scenario` of the summary is `{file, name, case, params, step_count, steps, steps_omitted, status, over_at_ms, handed_over}`. A screen opened midway can build the step table from it.

| Field | Contents |
|---|---|
| `file` | The scenario that was passed |
| `name`, `step_count` | From `scenario` of the check result |
| `case` | Optional selected scenario case name (`null` or omitted when none) |
| `params` | Optional resolved scenario parameters (`[{name, value, from, type?, values?, description?}]`, merging check metadata with result values) |
| `steps` | The steps that have arrived (in `index` order; the last state of each step) |
| `steps_omitted` | Number of steps beyond 1000 |
| `status`, `over_at_ms` | From `scenario` of the result (`null` until the result arrives, or set on handover from `state`) |
| `handed_over` | `true` only when the scenario passed and handed over to manual control; `false` otherwise (normal stop, failure, incomplete, or crash) |

- The fields of `steps[]` are the same as in the event. `text` and `message` are cut at 1000 characters.
- Once the result arrives, `steps` becomes the steps of the result (including `not_run`).

### Timeline of a scenario run (`api/timeline`)

The server adds `--timeline <file>` to every run with a scenario, and to every manual run (`scenario` omitted) that requests one or more recorded signals (`record`), virtual-time ECU events (`record_events: true`), or virtual-time CAN frames (`record_can: true`). The file is in a temporary directory of the server. The run's top-level `result.timeline` and the launcher's `log` line `timeline: <file>` name it (see "Recording a scenario run on a timeline" in [docs/timeline.md](../../docs/timeline.md)).

- When the run has ended, the server keeps the file if the launcher wrote a whole one: the file is not empty and the result has no `timeline-write` finding. Then the summary's top-level `timeline_url` is `api/timeline/<run_id>` (`null` until then or for runs without a recorded timeline).
- `GET api/timeline/<run_id>` returns the file as `application/json`, with `Content-Disposition: inline; filename="<scenario or config stem>.timeline.json"`. It needs the token, as every `api/` request does. A run that has no kept file (a manual run without `record`, `record_events`, or `record_can`, a run that is still running or wrote no whole file, an id the server never gave, a file removed) gets 404 `no-timeline`.
- The server keeps the files of the last `--keep-runs` runs that wrote one (default 4). When exceeding the limit, it evicts older passing runs ahead of failed ones and never evicts the run that just ended. All of them are removed when the server stops.
- Retained timeline metadata is exposed in retention order (oldest first, newest last) as `timelines[]` (`RetainedTimelineSummary`: `{run_id, timeline_url, file, variant, scenario, scenario_name, case, params, status, started_at, ended_at, ended_sim_ms, has_can_log}`) in `GET api/session`, WebSocket `hello`, and the final `state: "ended"` WebSocket `session` frame (omitted on intermediate `running` `session` frames). `status` is `"failed"` when the run failed (matching failed-run eviction protection), `"passed"` for a passing scenario run, or `"ended"` otherwise; `params` is a shallow copy of explicit request overrides (or `null`); `ended_at` matches `session.ended_at`; `ended_sim_ms` allows `0` or `null`; and `has_can_log` reflects whether an owned sibling `.canlog` file exists on disk.
- The page that draws the file is served at `timeline/` without a token (`timeline/`, `timeline/timeline.html`, `timeline/page.js`, and `timeline/vehicle-sil-timeline.js`, the element `<vehicle-sil-timeline>` that screens of the server can load too), with the same `Host` check and headers as the screen's files. It reads the token as the screens do (`#token=` in its URL, else the tab's sessionStorage under the key of `takeToken`, else a same-origin `BroadcastChannel` handoff from an open GUI tab) and sends it with `Authorization: Bearer`. Open it as `timeline/?src=/api/timeline/<run_id>`.

## Recording actions (`api/recording`)

For each run, the GUI server keeps the writes made through it (`api/write`) that were applied (`applied` and `applied_at_ms` of each participant's `operation`). This covers writes from every connected screen and from tools that use `api/write`. `GET api/recording` returns them as scenario YAML (for the current run, or for the run that ended last, until the next run starts). **The server writes no file.** The screen hands the YAML to the browser to save, and the browser decides where. Example: `recording.json`.

`{"recording": {"run_id", "file", "state", "available", "reason", "writes", "omitted", "unrecorded_unknown"?, "steps", "end_ms", "yaml", "kept_inputs"?, "segments"?}}`

| Field | Contents |
|---|---|
| `available` | Whether this run is recorded (`false` for a scenario run; `reason` gives the reason) |
| `reason` | Why `available` is `false`, or why `yaml` is `null` (no applied writes yet, or applied writes span multiple peer launch generations) |
| `writes` | Number of values in the YAML (across all segments when `segments` has multiple entries) |
| `steps` | Number of steps (`set`) (across all segments when `segments` has multiple entries) |
| `omitted` | Number of values left out (across all segments when `segments` has multiple entries) |
| `unrecorded_unknown` | Optional non-negative integer (omitted when 0): number of writes through this server whose outcome was unknown after dispatch started and before a sequence number was received |
| `end_ms` | Finalized end virtual time (ms) from `result.timing.sim_ms` once the run has ended (`simulation != "not_started"` and valid relative to the last step); `null` while running, on crash, when `simulation == "not_started"`, or when unavailable |
| `yaml` | The scenario YAML (`null` if none, or if applied writes span multiple peer launch generations — save from `segments` instead) |
| `kept_inputs` | Optional nested map `{peer: {variable: {value, seq, incarnation, connection_id}}}` (omitted when empty): the last value accepted through the GUI server for each peer and variable |
| `segments` | Optional array of per-generation recordings (`[{index, peers: {name: {generation, incarnation}}, writes, omitted, steps, end_ms, yaml}]`): omitted for legacy untagged writes; populated when writes carry peer launch generation metadata |

- **Retained GUI inputs (`kept_inputs`) vs. applied-only YAML**: `kept_inputs` tracks the last GUI-accepted value per peer and variable from `POST api/write` and `POST api/runs/<run_id>/step-and-read`. An entry is committed only after target admission (`queued`, `disconnected`, `applied`, or `cancelled`), never from `sent` alone, never from `invalid`, `late`, `rejected`, `busy`, or `unknown` outcomes, and never from direct Control Server writes. Updates are monotonic by `(seq, write_order)`, independent of the 2000-write / 512-open recording limits and independent of `available: false` (such as a handed-over scenario run). Values are retained across peer stop and disconnect, and pruned only when a restarted or updated peer supplies an incompatible schema (removed variable, changed type or role, non-writable variable, changed enum mapping, or out-of-range value). The GUI server holds the authoritative values: in JavaScript/TypeScript clients, numeric `kept_inputs` display values (`WriteScalarValue`) outside JavaScript's safe integer range (`±(2^53 - 1)`) are subject to floating-point rounding and must not be reused as exact values or used for identity comparison; use server-side `keep_inputs` on `POST api/runs/<run_id>/peers/start` for exact reuse.
- **Per-generation scenario YAML (`segments`)**: when peer launch generations are tracked, applied writes are grouped by per-peer launch generation and rendered at their actual `applied_at_ms` using the write-time enum definitions captured when each write was validated (a non-enum write stays numeric even if a later generation turns the variable into an enum, and a renamed/renumbered enum keeps its original generation's items). When every written peer has only one generation with applied writes (even if another peer restarted without applied writes), top-level `yaml` matches that single segment. When a peer has applied writes across multiple launch generations, top-level `yaml` is `null` (`reason` instructs saving each generation separately from `segments[]`); only the last segment uses the finalized `end_ms` (earlier segments have `end_ms: null`), and ECU start/stop is not replayed.
- Example: if `40` is applied, `50` is accepted (`queued`) and then `cancelled` before application, and a direct Control Server client writes `60`, then `kept_inputs` holds `50` while the recorded scenario YAML replays `40` at its applied time. When `50` is also applied, the scenario YAML records `50`.
- The comments at the top of the YAML give the reasons for values left out: either the limit of 2000 values was exceeded, or the participant name contains `.`. In a scenario, everything up to the first `.` is the participant name, so a participant whose name contains `.` cannot be addressed.
- When `end_ms` is `null` (mid-run, or when no finalized `result.timing.sim_ms` is available), `end_ms` is omitted from the YAML and the top comments note that the scenario ends at its last step (`<last> ms`). Once finalized after the run ends, the YAML includes top-level `end_ms: <end_ms>`, so replaying it runs up to the recorded run's end time without dummy writes or always-true `expect` steps.
- The YAML has `vehicle_sil_scenario: 2`, `name`, optional `end_ms`, and `steps`; the first step has `at_ms` (the virtual time of the step it was applied in), each subsequent step has relative `after_ms` (the delta from the previous step, so `expect` / `wait_until` steps can be inserted between steps without triggering `scenario-time`), and each step has `set`. The header comments also include a commented-out example of `expect` (`within_ms`) and `wait_until` (`timeout_ms`). Values applied at the same actual applied time go into one `set`. When multiple applied writes target the same ECU, variable, and actual applied time (`applied_at_ms`), the winner follows the Agent's apply priority: requested time (`at_ms`, treating omitted `at_ms` as the actual applied time), then operation `seq`, then write order within the request; the merged final value is recorded at that actual applied time.
- Variables are written `<participant>.<variable name>`; enums as the item name (always quoted; the value if the name is ambiguous).

How the YAML is written (following [docs/yaml-input-contract.md](../../docs/yaml-input-contract.md)):

- A variable name is unquoted only if it starts with a letter or `_`, contains only letters, digits, `_`, `-` and `.`, and contains a `.`; otherwise it is in double quotes.
- Characters other than printable ASCII (newline, tab, BOM, control characters, non-ASCII characters) are escaped as `\uXXXX` (and `\UXXXXXXXX`). `\xNN` is not used, because `\x80`..`\xFF` escapes are rejected by the YAML input contract.
- Reals always contain `.` (`1.0`, `1.0e+20`; read as numbers under YAML 1.2 Core and JSON). Non-finite numbers are not written.

Not in the YAML. Add what you need in an editor after saving:

- Time control (pause, step) and ECU start/stop.
- Writes that were not applied (`cancelled`, `late`, `rejected` and others).
- Writes made directly to the Control Server, not through the GUI server.
- Expected values (`expect`).
- Which screen or tool made a write (all writes of one run go into one scenario).

## Dashboard files

`GET api/dashboard?file=<configuration file>` reads `<name without extension>.dashboard.yaml` next to the configuration file, checks its shape, and returns it as JSON (for how to write it, see "Dashboard files" in [docs/gui-screens.md](../../docs/gui-screens.md#dashboard-files); the JSON Schema is [dashboard.schema.json](dashboard.schema.json)). It works without a run.

| Field | Contents |
|---|---|
| `path` | The dashboard file (relative to the root) |
| `found` | Whether the file exists. A missing file is not an error (the screen lays out the variables automatically) |
| `errors` | The errors (up to 50). If there is any, `dashboard` is `null` |
| `dashboard` | `{title, panels, sections}` |

- `errors[]`: `line` and `column` count from 1, `at` is the location in the data (`sections[0].items[2].widget`), and `message` is a sentence, not localized, that includes how to fix the problem.
- `panels` is `[{module, url}]`. `url` is relative to the screen's base and is where the module is loaded from (each path segment is percent-encoded).
- `sections` is `[{title, collapsed, span?, items}]` (`span`, when present, is `"normal"`, `"wide"`, or `"full"`).
- Each element of `items` has one of these shapes. A reader skips items of unknown shape.
  - `{variable: {peer, name}, widget, label, span?, options}` (`widget` and `label` are `null` if omitted; optional `span` is `"normal"`, `"wide"`, or `"full"`)
  - `{panel, label, span?, options, variables: [{peer, name}]}` (optional `span` is `"normal"`, `"wide"`, or `"full"`)
  - `{auto}` (`span` is not accepted on `auto` items)
- The server does not check whether a variable exists or whether a widget fits it (the screen checks against the current variable list).
- For `widget`, the server checks only the form of the name (starts with a lower-case letter); the screen checks which widgets exist.
- Dashboard YAML (`vehicle_sil_dashboard: 2`) follows the unified YAML 1.2 Core input contract ([docs/yaml-input-contract.md](../../docs/yaml-input-contract.md)): YAML anchors/aliases/merge (`&name`, `*name`, `<<`), a second document, explicit YAML type tags (`!!python/...`, etc.), duplicate keys, and forbidden numeric spellings (`010`, `0b`, `0o`, `1_000`) are errors. In `items[].options`, nested `null` values are preserved as JSON `null` and integers must stay within the JavaScript safe integer range `±(2^53 - 1)`. A file that is a symbolic link out of the root is not read.

| What is read | Limit |
|---|---|
| File size | 256 KiB |
| Nesting | 16 levels |
| Values | 50000 |
| Sections | 200 |
| Items (in total) | 2000 |
| Panel modules | 16 |
| One value (string, number) | 1024 characters |

### Panel modules

`GET panels/<key>/<path relative to the root>` returns the ES module of a custom panel as `text/javascript` (with `X-Content-Type-Options: nosniff`, the same CSP as other responses, and `Cache-Control: no-store`).

- `<key>` is a random value created at each start, and appears only in `url` of `api/dashboard`. A browser cannot add headers to a module import, so the key goes in the URL in place of the token. It is a different value from the token; knowing it lets you read panel modules and nothing else.
- Only regular `.js` / `.mjs` files in a directory named `panels` under the root are returned (up to 1 MiB; a link must also resolve into that `panels`). `panels` may be anywhere under the root, as long as neither `panels` nor a directory above it is a symbolic link.
- Paths with names that start with `.`, or that contain `..`, `\`, `:` or NUL, and requests with a wrong `<key>` get 404.
- The `Host` and `Origin` checks are the same as elsewhere.

## Limits

What the server keeps is limited; whatever exceeds a limit is counted and reported.

### Request bodies and texts

| What | Limit | When exceeded |
|---|---|---|
| The body of a request | 64 KiB; of `api/check`, `POST api/config`, and `POST api/scenario`, 6 MiB + 64 KiB (room for a text of 1 MiB however JSON escapes it: `\u0001` takes 6 bytes); of `POST api/can-codecs/register`, 8 MiB; of `POST api/can-codecs/decode-batch`, 4 MiB | 413 `too-large` |
| `text` of `api/check`, `POST api/config`, and `POST api/scenario` | 1 MiB as UTF-8 | 413 `text-too-large` |
| The file that `api/config` reads | 1 MiB | 413 `config-too-large` |

### Log limits

| What | Limit | When exceeded |
|---|---|---|
| Log per source | The last 2000 lines and 1 MiB | Drops old lines and counts them |
| Number of sources | 64 | Later sources share `*` |
| Whole log | 16 MiB | |
| One log line | 64 KiB | Not kept (still relayed) |

### Summary limits

| What | Limit | When exceeded |
|---|---|---|
| `check` | 4 MiB | `null` |
| `result` | 4 MiB | Only short, non-nested fields (example: `ws-kept-limit.json`) |
| `findings` | 1000 and 1 MiB | Counted in `findings_omitted` |
| `participants` | 256 participants, 4 KiB each | Counted in `participants_omitted` |
| `phase`, `time`, `registry`, `command` | 4 KiB each | Required fields are kept |
| `launcher_state` | 64 KiB | The one kept before stays, and the server says so once (`kept-limit`) |
| Unknown events | Not kept | Only relayed (screens that reconnect do not receive them) |

Required fields kept even beyond 4 KiB. If these alone exceed 4 KiB, the item is not kept.

| What | Required fields |
|---|---|
| participant | `name`, `state`, `pid`, `exit_code`, `signal`, `reason`, `stop_requested`, `control_link` |
| `phase` | The phase name |
| `time` | `sim_ms`, `late_steps`, `max_late_ms`, `slipped_ms`, `late_ms` |
| `registry` | `uri` |
| `command` | `seq`, `command`, `accepted`, `ms`, `at_ms`, `reason`, `id` |

### `problems`

| What | Limit |
|---|---|
| Written by the launcher (except stderr) | 100 |
| The server's own notifications (`kept-limit`, `no-result`, `output-left-open`, `stop-not-delivered`, `stop-escalated`, `launcher-silent`) | 50 more |
| Stderr | The first 20 lines and the last 30 lines, in addition |

### ECU variable limits

| What | Limit | When exceeded |
|---|---|---|
| Participants in the list | 256 | Counted in `peers_omitted` |
| Variables in the list (in total) | 10000 | Counted in `variables_omitted` |
| Variable name, enum item name | 256 characters | Not listed |
| Enum items | 256 | Not listed |
| Variables of an unknown type | | Not listed |
| Unit, description | 256 characters | Cut |
| Reason text | 500 characters | Cut |
| Values | Only the last set per participant | |
| Availability | Only the last state per variable; changes over 50 ms in one `availability` notification | |
| Operations kept | 256 | The completed ones are forgotten first |
| Operations in the summary | Every open operation kept, and the last 32 | |

### Watches, writes and WebSocket

| What | Limit | When exceeded |
|---|---|---|
| Watches per connection | 16 | |
| Variables named in one watch | 2000 | |
| Watch period | 20 ms to 60 seconds | |
| Values in one `api/write` | 256 | |
| `api/write` requests waiting their turn | 32 | 503 `write-busy` |
| Wait for the Control Server's response | 5 seconds | |
| WebSocket message sent by a screen | 256 KiB | |

### Time spent reading values

- Reading values takes at most half of the time, and reads happen one at a time. If reading is slow, values come later than requested.
- One call reads the participants of all watches whose period has come. Only when a response would not fit the limit and is split does one read issue several calls at once.
- If the Control Server has not sent its current state 10 seconds after connecting, the server reconnects.

### Live CAN trace (`limits.can`)

| What | Limit | When exceeded |
|---|---|---|
| Frames kept per run (`max_frames`) | 4000 | Oldest evicted from the server live-tail buffer (`dropped.buffer`) |
| Frames kept per network (`max_frames_per_network`) | 4000 | Oldest of that network evicted from the live-tail buffer (`dropped.buffer`) |
| Live-tail ring buffer memory budget (`max_bytes`) | 2 MiB (2097152) | Oldest evicted from the live-tail buffer (`dropped.buffer`; full history up to `can_max_bytes`, default 64 MiB, stays in C++ `CanRingLog` and `.canlog`) |
| Frames per `can_frames` message (`ws_batch_frames`) | 512 | Remaining frames sent in later batches (`has_more: true`); client backlog cap `ws_batch_frames * 8` (4096, excess surviving kept frames counted in `client_dropped`) |
| `watch_can` batch period (`ws_period_ms_min`–`ws_period_ms_max`, default `ws_period_ms_default`) | 50 ms to 5000 ms (default 100 ms) | Clamped to `[ws_period_ms_min, ws_period_ms_max]` |

## Generated wire examples

The canonical HTTP and WebSocket JSON examples referenced in the tables above (including `ws-can.json`) are not tracked in Git; they are generated and verified live by `gui/server/tests/test_protocol_examples.py` against the Events v4 stand-in launcher (`gui/server/tests/stub_launcher.py`, `serve [--once]`), the contract validator (`gui/server/tests/fake_runtime.py`), Pydantic typed models, and the offline-generated `openapi.yaml` and Draft 2020-12 schemas (`schemas/ws-server.schema.json`, `schemas/ws-client.schema.json`, `schemas/ws-command-event.schema.json`, and `schemas/cli-json.schema.json`).

- Export the schemas to `build/gui-protocol/` offline with `uv run python -m vehicle_sil_gui.openapi --write` (and check determinism with `--check`).
- Export the normalized JSON conversation captures to `build/gui-protocol/examples/` with `VEHICLE_SIL_EXPORT_PROTOCOL_EXAMPLES=build/gui-protocol/examples uv run pytest -n 4 gui/server/tests/test_protocol_examples.py`.
- `scripts/verify-gui.py` runs both exports and cross-checks every real Python capture and the TypeScript fixtures (`gui/client/src/testing/protocol-fixtures.ts`) against the client library parsers (`gui/client/src/protocol/`) and generated schemas via `npm --prefix gui/web run test:protocol-contract`.
- Process IDs, times, instances, paths of this computer, and numbers that change with each run are replaced with fixed values (`t_ms` is `seq × 10`, and `"<instance>-<n>"` run IDs are normalized to `"<n>"` in the exported JSON captures).

## See also

| Goal | Document |
|---|---|
| Browse all external API docs, schemas, and examples | [External API and Schemas](../../docs/external-api.md) |
| Build your own screen | [Build your own screen for the browser GUI](../../docs/howto/gui-screen.md) |
| Use the API from TypeScript (connection, reconnection, applying events to the summary, time commands, watching ECU variables, writes and their results) | The client library [gui/client](../client/README.md) |
| See a minimal client without a screen | [examples/gui_client/run.mjs](../../examples/gui_client/run.mjs) in the repository (plain JavaScript, no dependencies, Node 22 or later) |
| See targeted time commands (`id` correlation), reconnect (`after_stream_seq`), and `stop-session` without a library | [examples/gui_client/time-and-stop.mjs](../../examples/gui_client/time-and-stop.mjs) in the repository (plain JavaScript, no dependencies, Node 22 or later) |
| See a minimal client using the library's front door (`connect()`, `status`, `controls`, `run.start()`) | [examples/gui_client/front.mjs](../../examples/gui_client/front.mjs) in the repository (uses the library) |
| See an example that reads and writes ECU variables | [examples/gui_client/variables.mjs](../../examples/gui_client/variables.mjs) in the repository (uses the library) |

`run.mjs` and `time-and-stop.mjs` are run by `scripts/verify-gui.py` against `stub_launcher.py`. `examples/gui_client/` is not included in the prebuilt tools archive.
