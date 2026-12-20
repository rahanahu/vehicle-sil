# External API and Schemas

[日本語](ja/external-api.md)

Entry index for external tools, scripts, and custom screens that integrate with `vehicle-sil` via the GUI server API, launcher CLI/events, Control API, or YAML/JSON schemas. Every link on this page is repository-relative so that viewing a checked-out Git tag or release archive always resolves the matching specification, schemas, and examples; each linked document remains the single source of truth.

## GUI Server API (HTTP and WebSocket)

Protocol v7 (`vehicle_sil_gui: 7`) requires both `instance` and `run_id` uniformly on `POST /api/stop-session`, `POST /api/time`, and `POST /api/write`. The GUI server starts only with gRPC, matching stubs, and a launcher advertising `control-server` and `initial-control-v1`; `variables` summaries always include `initial` (`pending`, `ready`, or `failed`) and per-peer `step0_eligible` (see "Versioning and compatibility" in the protocol specification).

Every `/api/*` request sends `Authorization: Bearer <token>`, where the token is the part after `#token=` of the URL that `vehicle-sil-gui` prints (the `url` of `--json`); the WebSocket sends it in its first message (`auth`). A server started with `--no-auth` needs neither. A `POST` and the WebSocket also send `Origin` (the server's own origin). For a `curl` check in CI (`GET /api/dashboard`), see "Dashboard files" in [gui-screens.md](gui-screens.md#dashboard-files).

| Resource | Path | Contents |
|---|---|---|
| Protocol specification | [gui/protocol/README.md](../gui/protocol/README.md) | Authoritative HTTP and WebSocket Protocol v7 (`vehicle_sil_gui: 7`) spec: auth, Origin, run targeting (`instance` + `run_id`), `/api/time`, `/api/stop-session`, `/api/write`, `variables.initial` & `step0_eligible`, reconnect replay, behavioral ordering invariants, and limits |
| OpenAPI 3.1.0 (covering all `/api/*` HTTP operations) | `build/gui-protocol/openapi.yaml` (generated) | Offline-generated machine-readable contract for all `/api/*` HTTP operations (for example `TimeCommandRequest` with required `run_id` and `instance`, `TimeCommandAck`, `ScenarioSaveRequest`/`ScenarioSaveResponse`, `CanMonitorStartRequest`/`CanMonitorResponse`, `ErrorResponse`, status codes, `/api/runs/{run_id}/can/{summary,frames,buckets,latest,j1939/messages,exports}`, and `/api/can-codecs*`); also bundled as `protocol/openapi.yaml` in the prebuilt tools archive |
| WebSocket server frames schema | `build/gui-protocol/schemas/ws-server.schema.json` (generated) | Draft 2020-12 JSON Schema for every server-to-client WebSocket frame (`hello`, `synced`, `session`, `event`, `allowed`, `runtime`, `variables`, `values`, `operation`, `availability`, `dropped`, `resync`, `error`, `can_status`, `can_frames`) |
| WebSocket client frames schema | `build/gui-protocol/schemas/ws-client.schema.json` (generated) | Draft 2020-12 JSON Schema for every client-to-server WebSocket frame (`auth`, `watch`, `unwatch`, `watch_can`, `unwatch_can`) |
| WebSocket `command` event schema | `build/gui-protocol/schemas/ws-command-event.schema.json` (generated) | Draft 2020-12 JSON Schema for asynchronous WebSocket `command` events (`accepted`, `reason`, `message`, `id`, `asked_run`) |
| CLI `--json` readiness schema | `build/gui-protocol/schemas/cli-json.schema.json` (generated) | Draft 2020-12 JSON Schema for the `vehicle-sil-gui --json` stdout readiness line |
| Dashboard file schema | [gui/protocol/dashboard.schema.json](../gui/protocol/dashboard.schema.json) | Draft 2020-12 JSON Schema for `<configuration>.dashboard.yaml` |
| Wire examples | `build/gui-protocol/examples/` (generated) | Captured HTTP and WebSocket JSON exchanges covering the core HTTP endpoints and WebSocket frames, exported on demand via `VEHICLE_SIL_EXPORT_PROTOCOL_EXAMPLES=build/gui-protocol/examples uv run pytest -n 4 gui/server/tests/test_protocol_examples.py` and validated against the generated schemas |
| TypeScript client library | [gui/client/README.md](../gui/client/README.md) | `@vehicle-sil/gui-client` (`connect()`, `createFront()`, plus purpose-split subpaths such as `./ui`, `./can`, `./low`, `./protocol`, `./elements`, `./panel`, `./timeline`, and `./vite`; the README lists them all) |

All GUI Server API schemas (`openapi.yaml` and `schemas/*.schema.json`) are exported deterministically offline without starting a server into `build/gui-protocol/` (`uv run python -m vehicle_sil_gui.openapi --write` / `--check`, or `--stdout [TARGET]`) and are bundled under `protocol/` in the prebuilt tools archive.

## Configuration, Scenario, and Launcher Schemas

For scenario files, **validate syntax with JSON Schema, and validate against the target configuration with Launcher's `check`** (`vehicle_sil_launch check <config> --scenario <scenario>`, or `POST /api/check`). JSON Schema checks structure and value types only; Launcher `check` verifies participant names, variable names, types, ranges, and time-step constraints against the target ECUs.

| Schema | Path | Validates |
|---|---|---|
| Scenario YAML | [schema/scenario.schema.json](../schema/scenario.schema.json) | Scenario files (`vehicle_sil_scenario: 2`) — syntax only; pair with Launcher `check` |
| Scenario template YAML | [schema/scenario-template.schema.json](../schema/scenario-template.schema.json) | Scenario template files (`vehicle_sil_scenario_template: 2`) |
| Simulation configuration YAML | [schema/simulation.schema.json](../schema/simulation.schema.json) | Simulation configuration files (`vehicle_sil_simulation: 3`) |
| Project configuration YAML | [schema/project.schema.json](../schema/project.schema.json) | Optional GUI project defaults (`vehicle-sil.yaml`, `vehicle_sil_project: 2`) |
| CAN / J1939 codec YAML | [schema/codec.schema.json](../schema/codec.schema.json) | CAN and J1939 signal codec definitions (`vehicle_sil_codec: 1`) for `j1939_codegen`, runtime Trace decoding, and scenario `expect_can` |
| Run request JSON | [schema/run-request.schema.json](../schema/run-request.schema.json) | Launcher `--request` files and `POST /api/check` / `POST /api/run` intent fields (`vehicle_sil_run_request: 1`) |
| Scenario timeline JSON | [schema/timeline.schema.json](../schema/timeline.schema.json) | Output of `--timeline` and `GET /api/timeline/<run_id>` |
| Control Hub transport metrics JSON | [schema/control-metrics.schema.json](../schema/control-metrics.schema.json) | Output of `vehicle_sil_launch run --control-metrics <file>` (`vehicle_sil_control_metrics: 1`) |

## Manuals

| Area | Document |
|---|---|
| Shared YAML 1.2 Core input contract and migration | [yaml-input-contract.md](yaml-input-contract.md) |
| Browser GUI guide, security, and custom screens | [gui.md](gui.md), [gui-screens.md](gui-screens.md), [gui-custom-screen.md](gui-custom-screen.md), [Build your own screen for the browser GUI](howto/gui-screen.md) |
| Scenarios reference and test guide | [scenario.md](scenario.md), [Write tests with scenarios](howto/scenario-tests.md) |
| Simulation configuration and `check` | [simulation-config.md](simulation-config.md), [simulation-check.md](simulation-check.md) |
| Running simulations (`run`, `test`, `serve`) | [simulation-run.md](simulation-run.md) |
| Connecting a bus outside (`--connect`, `connections`) | [simulation-connect.md](simulation-connect.md) |
| Timeline recording (`--timeline`) and `vehicle_sil_timeline: 3` format | [timeline.md](timeline.md) |
| Events v4 (`serve [--once]`), stdin commands, and `version --json` | [simulation-events.md](simulation-events.md) |
| Control API (gRPC), Python SDK, CLI, and CAN/J1939 export | [control-api.md](control-api.md) |
| J1939 typed messages and runtime CAN/J1939 signal codecs (YAML/DBC) | [j1939-codec.md](j1939-codec.md) |
| AI coding agent workflow and bundled skills | [ai-workflow.md](ai-workflow.md) |
| C++ build, FetchContent, and public CMake targets | [build.md](build.md#use-from-another-project-fetchcontent), [architecture.md](architecture.md#targets) |

## Runnable Examples

| Example | Path | Demonstrates |
|---|---|---|
| Minimal raw HTTP + WebSocket client | [examples/gui_client/run.mjs](../examples/gui_client/run.mjs) | Node 22+ zero-dependency `fetch` + `WebSocket`: `api/app`, `api/check`, `api/run`, event stream |
| Targeted time commands, reconnect, and stop | [examples/gui_client/time-and-stop.mjs](../examples/gui_client/time-and-stop.mjs) | Node 22+ zero-dependency `{instance, run_id}` on `POST api/time` & `POST api/stop-session`, numeric `id` correlation (HTTP 200 vs. WS `accepted: true`/`false`), and WS reconnect with `after_stream_seq` |
| Client library examples | [examples/gui_client/run-with-library.mjs](../examples/gui_client/run-with-library.mjs), [examples/gui_client/front.mjs](../examples/gui_client/front.mjs), [examples/gui_client/variables.mjs](../examples/gui_client/variables.mjs) | Using `@vehicle-sil/gui-client` for run lifecycle, front-door `connect()`, and ECU variable watch/write/step |
| Custom screen starter template | [examples/gui_starter/README.md](../examples/gui_starter/README.md) | Building a custom browser UI served by `vehicle-sil-gui --web` |
| Python resident launcher (`Serve` / `RunHandle`) | [examples/launch_control/serve_runs.py](../examples/launch_control/serve_runs.py) | Running sequential simulations via `vehicle_sil_launch serve --control` |
| Scenario and run-request samples | [examples/ecu_main/scenarios/throttle_step.yaml](../examples/ecu_main/scenarios/throttle_step.yaml), [examples/ecu_main/requests/throttle_step.json](../examples/ecu_main/requests/throttle_step.json) | Complete scenario YAML and run-request JSON paired with `examples/ecu_main` |
| Full examples index | [examples/README.md](../examples/README.md) | All repository examples sorted by task |
