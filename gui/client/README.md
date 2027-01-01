# gui/client (`@vehicle-sil/gui-client`)

[日本語](README.ja.md)

Zero-dependency TypeScript client library and custom elements for the `vehicle-sil-gui` server. Runs in browsers and Node.js 22+.

Use this page for onboarding, choosing between `connect()` and `createFront()`, high-level recipes, and embedding the `vsil-*` custom elements across Vanilla JS/TS, Angular, React, Vue, and Svelte. For the low-level `createClient()` API, `variables.bind()`, full export tables, wire-adjacent details, and contributor tests, see [docs/gui-client-low-level.md](../../docs/gui-client-low-level.md).

**Desktop input.** Use a mouse, a keyboard, or both. Touch, multitouch, pen input and combinations involving them are unsupported. They can still trigger actions, including writes or a stop on a replacement run.

The built-in buttons remember the target when you press the button, an associated label, or an activation key. If the target changes, release and press again. A standalone `.click()` starts its own action. A direct API call chooses its target when called unless you supply one. Prefer the built-in parts for interactions that span multiple events.

In a closed shadow tree, let keyboard events reach the control. If a host hides both key events but allows the native click, it may look like a standalone activation and act on the replacement run.

## Contents

- [Installing and importing](#installing-and-importing)
- [Choosing standard Web Components vs custom HTML/CSS](#choosing-standard-web-components-vs-custom-htmlcss)
- [Choosing `connect()`, `createFront()`, or `createClient()`](#choosing-connect-createfront-or-createclient)
- [The front door (`connect()`)](#the-front-door-connect)
- [Recipes](#recipes)
- [Parts (custom elements)](#parts-custom-elements)
- [Framework setup](#framework-setup)
- [Migrating from v0.12.0](#migrating-from-v0120)
- [Low-level API and see also](#low-level-api-and-see-also)

## Installing and importing

Each release publishes `@vehicle-sil/gui-client` on npm (`latest` for releases, `next` for pre-releases) and attaches `vehicle-sil-gui-client-<version>.tgz` to the release and prebuilt tools archive. Install the same version as your GUI server: the client refuses a server speaking another GUI protocol version.

| Use                                                       | How to get it                                                                                                            | Import                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| TypeScript or any framework build (Angular, Vite, etc.)   | `npm install @vehicle-sil/gui-client@<version>` (or `npm install <path>.tgz`); no extra copy                             | `import { connect } from '@vehicle-sil/gui-client'`             |
| A page served by `vehicle-sil-gui --web`                  | Nothing to copy: served by the GUI server under `/vsil/`                                                                 | `import { connect } from '/vsil/vehicle-sil-gui-client.mjs'`    |
| External HTML or Node.js 22+ outside `--web` (zero-build) | Reference `<tools>/client/` directly, or copy the entire `client/` folder (including `chunks/`) next to your HTML/script | `import { connect } from './client/vehicle-sil-gui-client.mjs'` |

In external HTML, place the import in `<script type="module">` and serve both the HTML file and the copied `client/` folder (including `chunks/`) from the same HTTP server; in Node.js, use the same relative path from a sibling `.mjs` script:

```js
import { connect } from './client/vehicle-sil-gui-client.mjs';
```

All browser entrypoints share common ESM modules under `chunks/` via relative imports (you never import chunk filenames directly). When upgrading, replace the entire `client/` folder from the same build.

Where to find the built artifacts:

| File                                   | Prebuilt tools                                        | Build in the repository (`gui/web`)                                              |
| -------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| `vehicle-sil-gui-client.mjs`           | `<tools>/client/vehicle-sil-gui-client.mjs`           | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-client.mjs`          |
| `vehicle-sil-gui-ui.mjs`               | `<tools>/client/vehicle-sil-gui-ui.mjs`               | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-ui.mjs`              |
| `vehicle-sil-gui-can.mjs`              | `<tools>/client/vehicle-sil-gui-can.mjs`              | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-can.mjs`             |
| `vehicle-sil-gui-low.mjs`              | `<tools>/client/vehicle-sil-gui-low.mjs`              | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-low.mjs`             |
| `vehicle-sil-gui-protocol.mjs`         | `<tools>/client/vehicle-sil-gui-protocol.mjs`         | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-protocol.mjs`        |
| `vehicle-sil-gui-elements.mjs`         | `<tools>/client/vehicle-sil-gui-elements.mjs`         | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-elements.mjs`        |
| `vehicle-sil-gui-panel.mjs`            | `<tools>/client/vehicle-sil-gui-panel.mjs`            | `npm run build:client` -> `build/gui-client/vehicle-sil-gui-panel.mjs`           |
| `chunks/chunk-*.mjs`                   | `<tools>/client/chunks/chunk-*.mjs`                   | `npm run build:client` -> `build/gui-client/chunks/chunk-*.mjs`                  |
| `vehicle-sil-elements.css`             | `<tools>/client/vehicle-sil-elements.css`             | `npm run build:client` -> `build/gui-client/vehicle-sil-elements.css`            |
| `panel.d.ts`                           | `<tools>/client/panel.d.ts`                           | `npm run build:client` -> `build/gui-client/panel.d.ts`                          |
| `vehicle-sil-gui-client-<version>.tgz` | `<tools>/client/vehicle-sil-gui-client-<version>.tgz` | `npm run pack:client` -> `build/gui-client/vehicle-sil-gui-client-<version>.tgz` |

Package subpaths (`package.json` `exports`):

| Import path                            | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@vehicle-sil/gui-client`              | DOM-free high-level root: strictly 5 runtime exports (`connect`, `createFront`, `watch`, `until`, `ActionError`) plus `Front`, `RunHandle`, `ManualInputs`, `LaunchDraft`, `SpeedPreference`, `RunInputLifetime`, `RunTarget`, `WriteValue`, live CAN (`front.can`, `front.canMonitor`), `run.queryCanWindow`, and result/view types; zero custom-element registration side effects                                     |
| `@vehicle-sil/gui-client/ui`           | Custom widget and screen helpers (`createWaveforms`, `toWaveformSegments`, `createVariableEditor`, `createMomentary`, `bindMomentary`, `bindActionButton`, `bindNumberInput`, `createPeerOpTracker`, `createPeerControlView`, `parseExplicitInitialInputs`, numeric validation, scenario parameter/case helpers, launch-draft/time-lock rules, and per-bus gate helpers); zero custom-element registration side effects |
| `@vehicle-sil/gui-client/can`          | Historical/run CAN log analysis, decoding, and export (`createCanQueryController`, `createCanRowDecodeCache`, `decodeCanBatch`, `exportCan`, `CanLatestAccumulator`, scrollback/bucket/latest helpers, J1939 helpers, `matchesRawCanId`, `matchesJ1939Pgn`, codec error helpers); borrows `Front` and preserves `ActionError` translation                                                                               |
| `@vehicle-sil/gui-client/low`          | DOM-free low-level `createClient`, `createFrontWithTransport`, `getLowClient`, `diagnosticPeers`, same `ActionError`, raw `HttpError`/`WriteError`, `parseServerUrl`, `takeToken`, `fetchTransport`, `webSocketFactory`, session-state helpers, timeout/batch constants, and direct `GuiClient` request types                                                                                                           |
| `@vehicle-sil/gui-client/protocol`     | DOM-free curated public wire surface (`PROTOCOL_VERSION`, `PHASES`, `ProtocolError`, public wire types, `read*`/`build*` helpers, `normalizeCanMonitorRegistryUri`, `severityRank`)                                                                                                                                                                                                                                     |
| `@vehicle-sil/gui-client/elements`     | Registers the `vsil-*` custom elements; exports `setReasonText`, `setUiText`, `DEFAULT_UI_TEXT`, element classes, `VsilElementContracts`, and write-event detail types (`WriteQueuedInfo`, `WriteOutcome`, `WriteSuccess`, `WriteFailure`)                                                                                                                                                                              |
| `@vehicle-sil/gui-client/elements.css` | Optional zero-build baseline stylesheet (`[hidden]`, `:host([hidden])`, `.tabnum`, default `<vsil-*>` spacing, distinct `.vsil-caution` vs error styling, `@media (forced-colors: active)`); also served at `/vsil/vehicle-sil-elements.css`                                                                                                                                                                            |
| `@vehicle-sil/gui-client/vite`         | Zero-dependency `vehicleSilViteProxy(targetOrOptions?)` returning a Vite `server.proxy` map forwarding `/api`, `/ws` (`ws: true`), `/vsil`, `/timeline`, `/panels`, and `/can-exports` to `vehicle-sil-gui`                                                                                                                                                                                                             |
| `@vehicle-sil/gui-client/panel`        | Hot-reload-safe custom panel helpers (`definePanel`, `mountPanel`, `createPanelVariableHandle`) and `PanelVariableHandle` (`get()` snapshot with `display_value`, `display_enum_label`, `enum_label`, `items`, `write_phase`, `problem`; `writeLatest()`, `enqueue()`, `write()`, `bindRange()`) types (standalone `/vsil/panel.d.ts` also bundled)                                                                     |
| `@vehicle-sil/gui-client/timeline`     | Registers `<vehicle-sil-timeline>` (when a DOM is present) and exports headless timeline analysis functions (`readTimeline`, `buildModel`, `modelMetadata`, `valueAt`, `diffTimelines`, `earliestDivergenceMs`, `isWallClockVariable`, `decodeJ1939Id`, `filterCanFrames`, `filterEcuEvents`, `TIMELINE_MESSAGES`) plus element, event, and model types (Node-safe)                                                     |
| `@vehicle-sil/gui-client/react`        | Type-only JSX intrinsic element types for React 18 and 19 (no runtime dependency on `react`)                                                                                                                                                                                                                                                                                                                            |
| `@vehicle-sil/gui-client/vue`          | Type-only `GlobalComponents` types for Vue 3 (no runtime dependency on `vue`)                                                                                                                                                                                                                                                                                                                                           |
| `@vehicle-sil/gui-client/svelte`       | Type-only `SvelteHTMLElements` types for Svelte 5 (no runtime dependency on `svelte`)                                                                                                                                                                                                                                                                                                                                   |

- **Development server (Vite, `ng serve`, etc.)**: use `vehicleSilViteProxy()` from `@vehicle-sil/gui-client/vite` in `vite.config.ts` (proxies `/api`, `/ws`, `/vsil`, `/timeline`, `/panels`, and `/can-exports` to `http://127.0.0.1:8765` by default) and start `vehicle-sil-gui` with `--dev-origin http://127.0.0.1:<port>` (optionally `--no-auth` for local development; see "[Use a development server](../../docs/gui-custom-screen.md#use-a-development-server)" in `docs/gui-custom-screen.md`).

## Choosing standard Web Components vs custom HTML/CSS

Pick the entry path that matches how much of the UI you build yourself:

| Approach                                   | When to choose it                                                                                                                                                                              | Start here                                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Standard Web Components (`<vsil-*>`)       | Ready-made `<vsil-session>`, `<vsil-slider>`, `<vsil-value>`, `<vsil-time-controls>`, `<vsil-write>`, and `<vsil-momentary>` cover your screen.                                                | [examples/gui_starter](../../examples/gui_starter/README.md) and [Parts (custom elements)](#parts-custom-elements)                           |
| Custom HTML/CSS (`Front` + `ManualInputs`) | You build your own HTML/CSS sliders, numeric fields, gauges, waveforms, and buttons without `<vsil-*>`. Use `bindRange(input, { manual })` with the same `ManualInputs`'s `step` and `resume`. | [examples/gui_custom](../../examples/gui_custom/README.md) and [Share manual edits within one screen](#share-manual-edits-within-one-screen) |

[examples/gui_custom](../../examples/gui_custom/README.md) is a small, runnable no-build screen showing `view.current_value`, `bindActionButton`, `bindNumberInput`, ordinary input (`bindRange` + `ManualInputs`), explicit immediate send (`enqueue` / `applied`), momentary press-and-hold (`createMomentary` / `bindMomentary`), and a recent live waveform (`createWaveforms`) side by side.

## Choosing `connect()`, `createFront()`, or `createClient()`

| Entry point                                                         | Connects immediately?                                                                                                                                                                     | Shared page connection?                          | Best for                                                                                                                                                              |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await connect()` (no options, browser)                             | Starts WS and awaits `loadApp()` + initial WS sync (`waitForSync: true` by default)                                                                                                       | Yes (shared with standalone displays and writes) | Custom screens served by `--web`, scripts alongside `<vsil-*>` parts                                                                                                  |
| `await connect(serverUrl, options?)` / `await connect(options)`     | Starts WS and awaits `loadApp()` + initial WS sync by default (`waitForSync: true`; pass `{ waitForSync: false }` to resolve after `loadApp()`)                                           | No (dedicated connection; call `close()`)        | Node.js scripts/automation (accepts printed `http://.../#token=...` URL directly), second connection, or explicit `batchMs` / `watchPeriodMs`                         |
| `createFront(urlOrOptions?)`                                        | Starts WS and loads `/api/app` by default (`autoConnect: true`; pass `{ autoConnect: false }` to call `getLowClient(front).connect()` and `loadApp()` yourself; `{ signal }` auto-closes) | No (dedicated connection; call `close()`)        | Apps that must render UI before the server answers or while offline (auto-fills browser `baseUrl` and `takeToken(window)` when `window` is present)                   |
| `createFrontWithTransport(options)` (`@vehicle-sil/gui-client/low`) | Same `autoConnect` semantics as `createFront`, plus custom `http` / `socket` transport injection                                                                                          | No (dedicated connection; call `close()`)        | Standard Angular GUI (`gui/web` with `{ autoConnect: false }`), custom transports, and transport-level tests                                                          |
| `createClient(options)` (`@vehicle-sil/gui-client/low`)             | No (call `client.connect()` and `client.loadApp()` yourself)                                                                                                                              | No                                               | Low-level access to raw session/events/logs, multi-variable atomic writes, or `variables.bind()` ([docs/gui-client-low-level.md](../../docs/gui-client-low-level.md)) |

Option objects use camelCase keys (`ConnectOptions` and `CreateFrontOptions` extend `PublicConnectionOptions` without `http`/`socket`; low-level `ClientOptions` and `CreateFrontWithTransportOptions` in `@vehicle-sil/gui-client/low` add `http` and `socket`):

| Option            | Type / range                                                          | Default                                                         | Purpose                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | --------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `baseUrl`         | `string` (required in Node; optional in browsers for `createFront()`) | Server root in `connect()` and browser `createFront()`          | GUI server root URL (`http://127.0.0.1:<port>/`); if it includes `#token=...`, `parseServerUrl()` extracts the token and strips the fragment (a conflicting `token` throws)                                                                                                                                                                                              |
| `token`           | `string \| null \| (() => string \| null)`                            | `takeToken(window)` in browser `connect()` / `createFront()`    | Bearer/WS token from `#token=...`; omit or pass `null` for `--no-auth`                                                                                                                                                                                                                                                                                                   |
| `waitForSync`     | `boolean` (`ConnectOptions` only)                                     | `true`                                                          | When `true` (default), `connect()` waits for initial WS sync (`status.link === 'online'`, tolerating transient disconnects within `timeoutMs`) after `loadApp()` before resolving; pass `false` to resolve as soon as `loadApp()` finishes                                                                                                                               |
| `timeoutMs`       | finite `number > 0` (`ConnectOptions` only)                           | `answerTimeoutMs` (`ANSWER_TIMEOUT_MS`)                         | Total deadline covering `/api/app` and initial WS sync during `connect()`                                                                                                                                                                                                                                                                                                |
| `autoConnect`     | `boolean` (`CreateFrontOptions` only)                                 | `true`                                                          | When `true` (default), `createFront()` starts the WebSocket and loads `/api/app` in the background (retrying `/api/app` on reconnect if still unloaded); pass `false` to defer `getLowClient(front).connect()` and `loadApp()`                                                                                                                                           |
| `signal`          | `AbortSignalLike` (`ConnectOptions` / `CreateFrontOptions`)           | unset                                                           | Cancels `connect()` and closes the temporary `Front` before rejecting with `aborted`, or automatically calls `front.close()` on `createFront()` when aborted (or immediately if already aborted)                                                                                                                                                                         |
| `origin`          | `string`                                                              | Origin of `baseUrl` in Node; unset in browsers/Workers          | Override `Origin` header (do not pass in browsers or Web Workers)                                                                                                                                                                                                                                                                                                        |
| `answerTimeoutMs` | finite `number > 0`                                                   | `5000` (`ANSWER_TIMEOUT_MS`)                                    | Timeout waiting for a time command reply, `front.synced()` default timeout, and initial WS sync on `run`/`time`/`write`                                                                                                                                                                                                                                                  |
| `batchMs`         | finite `number` `0..1000`                                             | `100` (`BATCH_MS`), auto-tracks shorter active watch `periodMs` | Coalescing interval for incoming WebSocket notifications (`0` flushes on a microtask; control frames `synced`, `operation`, `error`, and `command` always flush immediately). When omitted, shrinks automatically to the shortest active variable watch period (up to `BATCH_MS`) and restores to `100` ms when watches close; an explicit `batchMs` is never overridden |
| `watchPeriodMs`   | finite `number` `20..60_000`                                          | `100` (`WATCH_PERIOD_MS`)                                       | Default polling interval for variable watches (rounded down to `WATCH_PERIODS_MS` and clamped to server limits)                                                                                                                                                                                                                                                          |
| `onError`         | error sink                                                            | `console.error`                                                 | Subscriber error handler (`http` and `socket` transport injection are rejected on root `connect`/`createFront` and available on `createFrontWithTransport` / `createClient` in `@vehicle-sil/gui-client/low`)                                                                                                                                                            |

Unknown keys, legacy snake_case keys (such as `base_url` or `timeout_ms`), and `http`/`socket` on root `connect`/`createFront` are rejected immediately before transport with `ActionError(..., 'refused')`.

- **Parsing the printed server URL (`parseServerUrl(url)` in `@vehicle-sil/gui-client/low`) and CAN monitor loopback shorthand (`:8500`)**: `parseServerUrl(url)` accepts a full GUI server `http://` or `https://` URL **string** (`http://127.0.0.1:<port>/#token=<...>`; pass `url.href` if you have a `URL` object), splits it into `{ baseUrl, token }` (`token` is `null` when `#token=` is absent or empty), and throws `ActionError('invalid-argument', ..., 'refused')` for non-string values (including `URL` instances and `{ href }` objects), empty strings, non-HTTP(S) schemes, invalid URLs, or malformed `#token=` percent-encoding—never echoing credentials, the `#...` fragment, or the token. Passing the printed URL directly to `connect(serverUrl, options?)` (where `options` omits `baseUrl`) or as `baseUrl` applies `parseServerUrl()` automatically. Note that `parseServerUrl()` / `connect()` require a full URL (`http://...`); loopback port shorthands such as `':8500'` (`127.0.0.1:8500`, `localhost:8500`, `[::1]:8500`, `':8500'`) apply to **CAN monitor registry URIs** via `normalizeCanMonitorRegistryUri(':8500')` (`@vehicle-sil/gui-client/protocol`) / `front.canMonitor.start({ registry_uri: ':8500', ... })`, which expand `':8500'` to `'silkit://127.0.0.1:8500'`. If a browser tab's token is rejected (e.g., after the GUI server restarts), open the new URL printed by the server in a new tab, or paste it into the address bar and reload.
- **Startup sync and fail-fast**: `connect()` starts the WebSocket connection, awaits `loadApp()`, and waits for initial WebSocket sync (`status.link === 'online'`) by default (`waitForSync: true`, tolerating transient initial WS disconnects within `timeoutMs` while **rejecting immediately** if `loadApp()` fails or the server returns `rejected` / `incompatible`). Pass `{ waitForSync: false }` to resolve right after `loadApp()` (and call `await front.synced()` later if needed), or pass `{ signal }` / `{ timeoutMs }` to bound startup. `createFront()` returns synchronously so browser UIs can render while offline, opening the WebSocket and loading `/api/app` in the background by default (`autoConnect: true`, retrying `/api/app` on reconnect; pass `{ autoConnect: false }` to drive `getLowClient(front).connect()` yourself, or `{ signal }` to auto-close on abort).

## The front door (`connect()`)

`connect()` returns a `Front`: reactive `Readable` state (`status`, `clock`, `controls`, `scenario`, `timeline_url`, `timelines`, `peers`, `outside`, live `can`), screen helper factories (`createManualInputs`, `createLaunchDraft`, `createSpeedPreference`, `createRunInputLifetime`), Promise-based actions (`synced`, `run`, `time`, `sweep`, `enqueueVariables`, `writeVariables`, `canMonitor.{status,start,ready,stop}`, `direct.{candidates,status,prepare,start,stopAll}`, `check`, `scenarios`, `saveScenario`, `connections`, `configs`, `recording`, `timeline`, `dashboard`, `prepare`, `readConfig`, `describeAgain`, `saveConfig`), and per-variable handles (`variable(ref)`, `variables(refs)`). Each `Front` owns one underlying `GuiClient`; for low-level access within the same module graph, call `getLowClient(front)` from `@vehicle-sil/gui-client/low`.

```ts
import { ActionError, connect, watch } from '@vehicle-sil/gui-client';

// In a page served by --web, use session.front for parts grouped under <vsil-session>.
// In Node.js, pass the printed URL directly (e.g. connect(serverUrl)) or { baseUrl, token }.
const client = await connect();
const startButton = document.querySelector<HTMLButtonElement>('#start')!;
const banner = document.querySelector<HTMLElement>('#banner')!;

const stop = watch([client.status, client.controls], (status, controls) => {
  startButton.disabled = !controls.start.ok;
  startButton.title = controls.start.reason?.message ?? '';
  banner.textContent = status.problem?.message ?? '';
});

try {
  await client.time.pause();
  const win = await client.time.step(100); // resolves with StepWindow once exact stop point is confirmed
  console.log(win.from_ms, win.to_ms, win.delta_ms);
} catch (error) {
  if (error instanceof ActionError) console.log(error.code, error.message, error.outcome);
}
```

Data fields use the wire's snake_case names (`force_stop`, `sim_ms`, `can_write`); methods and JS options use camelCase (`forceStop`, `runUntil`, `timeoutMs`). Every `Readable` returns the same reference while unchanged and has unbound `get` / `subscribe` methods (compatible directly with React `useSyncExternalStore`).

### `status`, `clock`, and `controls`

- **`status`**: `{ link, run, run_id, target, file, result, problem }`.
  - `link`: `'connecting' | 'online' | 'offline' | 'rejected' | 'incompatible'`.
  - `run`: `'none' | 'starting' | 'waiting' | 'running' | 'paused' | 'stopping' | 'ended' | 'crashed'`.
  - `run_id`: `string | null` — the server's run identifier for the active, newly answered (`starting`), or last ended/crashed run (`null` before any run, or while a superseding start has not yet received its new `run_id`).
  - `target`: `RunTarget | null` — `{ instance, run_id }` of the current or last known session (including while `'stopping'`), or `null` before any run/instance is known.
  - `result`: `{ end, scenario, ok, message }` while `run` is `'ended'` or `'crashed'`.
  - `problem`: `{ code, message } | null` — connection errors first, otherwise the newest of launcher crash, failed run, or last failed action (variable write errors appear on `variable.get().problem` instead).
- **`clock`**: `{ sim_ms, speed, actual_speed, pacing }` (`pacing`: `'not-paced' | 'on-time' | 'late'`). Separated from `status` because `sim_ms` updates frequently. While a run is active, `sim_ms` also reflects newer `sim_ms` timestamps carried by incoming `values` frames so the displayed clock does not lag behind high-frequency variable watches; it resets on run switch and never exceeds an ended, crashed, or finishing run's session time.
- **`controls`**: `{ start, stop, force_stop, pause, resume, step, run_until, speed, save, write }`. Each entry is `{ ok, reason, caution }` where `reason` and `caution` are `{ code, message } | null`. Branch on `code` rather than matching the English `message`. For the complete table of every `controls.*.reason.code` and `caution.code` (plus `--time-policy` precedence and `free` default speed), see "[Control reason codes, caution codes, and `--time-policy`](../../docs/gui-custom-screen.md#control-reason-codes-caution-codes-and---time-policy)" in `docs/gui-custom-screen.md`.
- **`scenario`**: `Readable<FrontScenario | null>` (`{ file, name, case?, params?, step_count, steps, steps_omitted, status, handed_over, over_at_ms }`). Each `ScenarioStep` in `steps` promotes optional structured `failure` (`ScenarioStepFailure`: `at_ms`, `code`, `conditions[]`, `writes[]`) and `can_evidence` (`ScenarioStepCanEvidence`: `network`, `kind`, `matched_count`, `signals[]`, and target ID/PGN/timestamp metadata) directly on the step—do not parse `step.message` to recover failed conditions, writes, or CAN signals. Absent keys stay `undefined` (omitted) and are never fabricated as empty objects, while present empty arrays (`conditions: []`, `writes: []`, `signals: []`) and `matched_count: 0` are preserved as-is. During a run, `can_evidence` arrives on decided `expect_can` `scenario_step` events and `failure` arrives on the run `result` (both survive `GET api/session` reconnects).

```ts
import type { ScenarioStep } from '@vehicle-sil/gui-client';

function describeStepFailure(step: ScenarioStep): string[] {
  const lines: string[] = [];
  if (step.failure) {
    for (const c of step.failure.conditions) {
      lines.push(`${c.variable}: actual=${c.actual ?? 'none'} @ ${c.sample_ms ?? '-'} ms`);
    }
    for (const w of step.failure.writes) {
      lines.push(`${w.variable}: applied=${w.applied ?? 'unknown'} (${w.reason ?? 'none'})`);
    }
  }
  if (step.can_evidence) {
    lines.push(`${step.can_evidence.network}: matched=${step.can_evidence.matched_count}`);
    for (const s of step.can_evidence.signals) {
      lines.push(`${s.name}: expected=${s.expected}, actual=${s.actual}, matched=${s.matched}`);
    }
  }
  return lines;
}
```

### `run`, `time`, and `until()`

- **`synced(options?)`**: waits until `status.link === 'online'`. Rejects immediately on `rejected`, `incompatible`, `offline`, or `close()`. Defaults `timeoutMs` to `answerTimeoutMs` (or `ANSWER_TIMEOUT_MS`). Failures do not write to `status.problem`.
- **`run.start(intent?, { file?, parameters?, waitUntil?, signal?, timeoutMs? }?)`**: starts a run and resolves with a pinned `RunHandle` once both `POST api/run` and WebSocket `session` registration match. If a run is running or paused, a new start rejects with `already-running`. For a normal start, `waitUntil: 'ready'` waits until the new run is `'running'` or `'paused'` and both the variable catalog and initial catalog are ready (`status === 'ready'` and `initial.state === 'ready'`). `front.run.start({ start_paused: true }, { waitUntil: 'ready' })` also waits for the launcher's actual stop point on the same run and connection. `intent` uses the keys of `schema/run-request.schema.json` (`variant`, `params`, `scenario`, `case`, `after_scenario`, `record`, `record_after_fail_ms`, `record_events`, `record_can`, `can_max_bytes`, `disable`, `enable`, `manual`, `strict`, `speed`, `start_paused`, `stop_at_ms`, `late_tolerance_ms`, `connect`, `time_policy`); omit unset keys rather than sending `null` (`record_after_fail_ms` only takes effect when `scenario` is specified). `start_paused` accepts only a boolean or `undefined` (omitted, `undefined`, and `false` omit it from the normal request body; explicit `true` keeps the run paused). Non-boolean values (such as `"false"`, `"true"`, `null`, numbers, arrays, or objects) are rejected with `ActionError('invalid-argument', ..., 'refused')` before starting or checking, with no implicit boolean coercion; text `check()` retains its existing `unknown-field` rejection for `start_paused`. To start with the same options as the ended session, pass `session.intent` directly: `const run = await front.run.start(session.intent, { file: session.file })` (`session.intent.scenario` is already root-relative).
- **`run.current()` / `run.attach(target)`**: `current()` returns the active `RunHandle | null`. `attach(target)` pins a `RunHandle` to an explicit `RunTarget`. Use either handle for explicit time, stop, and variable operations. Check the `can_write` and `block` fields from `run.variable(ref).get()` for its current writability. The client revalidates write permission before sending.
- **`RunHandle.ready(options?)` / `RunHandle.done(options?)`**: `run.ready()` waits until the pinned run reaches `'running'` or `'paused'` (`waitForVariables` defaults to `true`) and resolves with `FrontStatus`; `run.done()` waits until it reaches `'ended'` or `'crashed'` with a non-null `result` and resolves with `FrontResult`. Both reject if superseded (`session-changed`), failed, or closed.
- **`RunHandle.readSnapshot(read, options?)`**: fetches an authoritative paused-point (or retained post-end, until replaced) variable snapshot via `GET api/runs/{run_id}/snapshot` in 1 HTTP call without merging into live WebSocket state. Accepts `"Peer.variable"` strings or `{ peer, name }` `VariableRef` objects and resolves with `ReadSnapshotResult` (`target`, `run_state`, `sim_ms`, `sim_ns: bigint`, `holding`, and 5-variant `SnapshotReading` per alias: `'observed' | 'waiting' | 'ecu-disconnected' | 'not-settled' | 'missing'`).
- **`RunHandle.stepAndRead(options)`**: coordinates optional flat `writes`, conditional virtual-time advance (`stepMs` or `runUntilMs`), exact stop confirmation, settled `read` (string or `{ peer, name }`), and write/Step-0 `staged_writes` reconciliation in 1 HTTP call (`POST api/runs/{run_id}/step-and-read`, client fetch timeout `timeoutMs + 5_000`). Enforces immediate non-queued bidirectional exclusion with normal writes (`queued` apply-wait writes are allowed; active `stepAndRead` rejects new normal writes on all keys without buffering/auto-resending while keeping `pause`, `stop`, `forceStop`, `setSpeed`, and `GET` unblocked).
- **`RunHandle.queryCanWindow(window, filter?, options?)`**: separated CAN frame (`mode?: 'frames'`) and J1939 message (`mode: 'j1939'`, filtered by completion timestamp `ack_at_ns ?? at_ns`) window query reusing the per-client 2-query concurrency gate. Accepts a `StepWindow` (`initial_hold: true` uses closed `[from_ns, to_ns]`, normal steps use half-open `(from_ns, to_ns]`) or `{ from_ms, to_ms }`, remains available for retained `.canlog` runs even after replacement, and resolves non-reject `CanWindowResult` (`'complete' | 'incomplete' | 'not-recorded' | 'unavailable'`; rejects only on invalid arguments or caller `AbortSignal`).
- **`run.stop(options?)` / `run.forceStop(options?)`**: stops the run (accepts `TimeActionOptions` `{ target?, signal?, timeoutMs? }`, or call `runHandle.stop()` / `runHandle.forceStop()` directly on a `RunHandle`). If called while `link === 'connecting'` (for example after `await connect(url, { waitForSync: false })` or `createFront()`), `run.stop()`, `run.forceStop()`, `time.*()`, and `variable().enqueue()` / `write()` automatically wait for the initial WebSocket sync (up to `answerTimeoutMs`) instead of failing on a not-yet-synced state.
- **`run.startPeer(peer, options?)` / `run.stopPeer(peer, options?)` and `RunHandle.startPeer` / `stopPeer`**: starts, restarts, or stops one registered participant inside the active or pinned run (`POST api/runs/{run_id}/peers/start` and `.../stop`). `startPeer()` accepts `PeerStartOptions` (`{ keepInputs?: 'all' | readonly string[], resetInputs?: readonly string[], initialInputs?: Readonly<Record<string, WriteValue>>, timeoutMs?, signal? }`; `front.run.startPeer` also accepts `target?: RunTarget | null`) and resolves with `PeerStartResult` (`{ instance, run_id, peer, connection_id, incarnation }`). `stopPeer()` accepts `PeerStopOptions` (`{ peerTarget?: WriteTargetRef, timeoutMs?, signal? }`; `front.run.stopPeer` also accepts `target?: RunTarget | null`, while `RunHandle.stopPeer` is already pinned to its run and accepts `peerTarget` rather than `target`/`instance`/`run_id`) and resolves with `PeerStopResult` (`{ instance, run_id, peer, connection_id, incarnation, forced }`). Neither auto-retries nor silently rebinds to a newer peer generation.
- **`time.pause(options?)` / `resume(options?)` / `step(ms, options?)` / `runUntil(atMs, options?)` / `setSpeed(value, options?)`**: accepts `TimeActionOptions` (`{ target?, signal?, timeoutMs? }`; passing a bare `{ instance, run_id }` rejects with `ActionError('invalid-argument', ..., 'refused')`). `runUntil(atMs)` requires an integer in `0..limits.step_ms_max` (`10^12 ms` by default) and rejects negatives, decimals, non-finite values, or values above the limit locally with `invalid-argument`. `pause` always dispatches `POST /api/time` and resolves once WS `state` confirms the pause transition; `resume` is a no-op if already running and otherwise resolves once WS `state.paused === false`; `step` and `runUntil` use conditional CAS (`if_time_epoch`) and resolve with a strict 6-key `StepWindow` (`{ from_ms, to_ms, delta_ms, from_ns, to_ns, initial_hold }`) once accepted and the exact stop point (`paused_at_ns === BigInt(at_ms) * 1_000_000n`, `time_epoch === E + 1`, `holding === false`) is confirmed without waiting for live Watch UI frames. Another sender's command or epoch jump before arrival rejects with `ActionError('interrupted', ..., 'unknown')`.
- **`until(source, test, { timeoutMs?, signal?, failIf? })`**: resolves with the first value matching `test` (checking the current value immediately). When `failIf(value)` returns an `ActionError`, `Reason`, `string`, or `true`, the wait rejects immediately with an `ActionError` instead of waiting for `timeoutMs`. Otherwise rejects with `ActionError('timeout' | 'aborted', ..., 'unknown')` (including `(last observed: ...)` in timeout errors). Options are strictly camelCase (`timeoutMs`, `signal`, `failIf`); unknown keys reject with `unknown-field`.
- **`timeline(options?)`, `timeline_url`, and `timelines` — inspecting completed or `--speed max` runs**: `client.timeline({ runId?, url?, signal? })` fetches the recorded timeline JSON over the authenticated transport (`GET api/timeline/<run_id>` or a relative `options.url`, defaulting to the current `client.timeline_url.get()`, and rejecting with `no-timeline` when none is available yet; failures do not write to `status.problem`). `client.timeline_url.get()` (and `session.timelineUrl` on raw `SessionView`) points to `api/timeline/<run_id>` for both scenario runs and manual runs with `record`, `record_events`, or `record_can`. On a manual run, pass `record: [...]` to populate variable `series[]` (`record_can: true` alone records CAN frames with `series: []`). `client.timelines` (`Readable<readonly RetainedTimelineSummary[]>`) tracks the server's retained timelines in oldest-first order and updates atomically before `status` / `session` subscribers observe `ended`. For completed runs and fast `--speed max` runs—where live variable polling skips intermediate steps—fetch the timeline JSON for every recorded virtual-time step sample (the server retains `--keep-runs N` timelines, default 4, keeping failed runs ahead of older passing ones).
- **`dashboard(options?)`**: reads the dashboard file next to `options.file` (default: the start-up file) via `GET api/dashboard`, returning `Promise<DashboardResponse>`. Failures do not write to `status.problem`.
- **`canMonitor.{status,start,ready,stop}` and `saveScenario(request)`**: `front.canMonitor.status(options?)`, `start(req, options?)`, `ready(options?)`, and `stop(options?)` manage external CAN monitor discovery and capture; `front.saveScenario(request)` validates and atomically saves a scenario file via `POST /api/scenario` (mapping errors to `ActionError`).
- **`direct.{candidates,status,prepare,start,stopAll}` (Standalone Direct Vector XL diagnostics)**: server-scoped (`DirectXlOwner` + `DirectCatalog`, independent of SIL Runs) HTTP wrappers over `GET api/direct/candidates`, `GET api/direct`, `POST api/direct/prepare`, `POST api/direct/start`, and `POST api/direct/stop-all`. All methods map errors to `ActionError` without writing to `status.problem`, never auto-retry mutating requests, and `stopAll()` verifies that every requested target is confirmed on the same server `instance` (rejecting mismatches with `ActionError('unconfirmed-batch', ..., 'unknown')`).
- **`problem` and `HttpError.detail`**: `ActionError` (root & `/low`) and `HttpError` (`/low`) both expose `code` (`string | undefined` on `HttpError`) and `detail` (`unknown`, returning `this.problem?.detail` on `HttpError` or `undefined` when omitted or when `problem === null`) for structured server error payloads.
- **Raw `SessionView` access (`getLowClient(front).session.session.get()`)**: import `getLowClient` from `@vehicle-sil/gui-client/low` and read `getLowClient(front).session.session.get()` (or subscribe to `session`) to inspect the raw `SessionView | null` (logs, participant states/PIDs/exit codes, scenario step details, `timelineUrl`, `intent`, and `launcherState?.allowed`; read `session.allowed.get()` for server-level `allowed`).
- **Step-0 parameter staging (`options.parameters`)**: pass `role: "parameter"` variable values per call via `front.run.start(intent?, { parameters })`. Malformed keys, duplicates, and scenario combinations are rejected locally before sync or HTTP (`ActionError('staged-parameters-with-scenario', ..., 'refused')`; pass scenario overrides via `intent.params`, or run without a scenario using `runUntilMs` + `measure` in `sweep()`). Empty `parameters` follow the normal start path. Direct `front.run.start(..., { parameters })` does not consult a cached `check()` result: when `parameters` is non-empty, `start()` starts paused internally (after validating the original `start_paused` input), pins the run to `(instance, run_id, connectionEpoch)`, waits for the C++-proven initial catalog (`initial.ready`) plus actual initial holding (`paused && holding && paused_at_ns === 0n`), and validates every item against the real Run's Step-0 catalog before issuing any write: only required controllable ECUs (`step0_eligible: true`) are eligible (optional, disabled, or non-controllable participants fail as `not-step0-target`, distinct from `unknown-variable`), followed by existence, `role === 'parameter'`, `writable === true`, type, enum item, and declared range. For enum parameters, both names and numeric values are validated against declared items and range (`invalid-argument` for undeclared names/values or non-safe integers; `out-of-range` for declared items outside the declared range), and valid enum names are preserved and sent as strings. Any invalid item in a batch issues zero write POSTs and zero automatic resumes, leaving the run held paused (with `detail.target` and `detail.stage: 'stage'`) for explicit manual inspection and stop (see the target-checked stop pattern in [docs/gui-custom-screen.md](../../docs/gui-custom-screen.md#rules-for-building-a-screen)). Staging sends one batch write requiring both `all_queued: true` and a valid `seq` (**receipt** confirms queueing only; **application** happens at the first step), then resumes once (unless `start_paused: true` was explicitly passed) and waits for application. On partial receipt (`write-not-queued`), lost write/resume response, or `initial.failed` (`not-ready`), `start()` never auto-resumes, auto-resends, or auto-stops—inspect the run state and `error.operation`, stop the run, and start a fresh run. The client guarantees zero initial writes and zero automatic resumes on validation failure, not zero ECU cycles during a manual stop; to cancel a wait before the run is registered, abort the `signal` passed to `start()`. Concurrent time commands from another tab or external client during Step-0 staging are outside this guarantee.
- **Sequential parameter sweeps (`front.sweep(cases, options?)`)**: runs an ordered list of cases with per-case Step-0 `parameters`, optional `runUntilMs` / `collect` / `measure` hooks, and `AbortSignal` cancellation without leaking subscriptions, returning `SweepCaseResult[]` (`run_id`, `timeline_url`, `values`, `output`, `error`). Case `intent.start_paused` takes precedence; when `runUntilMs` is set, `start_paused: true` is filled only if the merged value is `undefined` (an explicit `false` is not overwritten). For each case, the outcome (success or continuable operational failure) is finalized and per-case subscriptions are released in `finally` before the case is recorded once and `onCaseDone(caseResult)` is called once. A synchronous `throw` from `onCaseDone` propagates the exact thrown value unchanged and stops the sweep immediately under both `continueOnError: false` and `continueOnError: true` without double-recording, re-notifying, or starting the next case. Operational failures continue only when `continueOnError: true` (including a `staged-parameters-with-scenario` refusal recorded on that case's `SweepCaseResult` as `ok: false`, `result: null`, `error: ActionError`). `onCaseDone` returns `void`; returned Promises are not awaited, so handle async rejections inside the callback.

Check the run result and each required observation separately. `row.ok` reports whether the run succeeded, not whether every expected variable value was observed. `0` and `false` are valid observed values, whereas `null`, `undefined`, and missing keys indicate missing observations. Checking whether an observed value meets pass/fail criteria is also separate.

```ts
import type { SweepCaseResult } from '@vehicle-sil/gui-client';

// Check the run result and each required observation separately.
export function readObserved(row: SweepCaseResult, required: readonly string[]) {
  if (!row.ok) throw row.error ?? new Error('Run failed');
  for (const key of required) {
    if (!Object.hasOwn(row.values, key) || row.values[key] == null) {
      throw new Error(`Missing observation: ${key}`);
    }
  }
  return row.values;
}
```

### One variable (`client.variable(ref)`)

Pass `"ECU.variable"` (split at the first dot) or `{ peer, name }` (when the ECU name contains a dot).

```ts
import { connect } from '@vehicle-sil/gui-client';

const client = await connect();
const slider = document.querySelector<HTMLInputElement>('#throttle')!;
const throttle = client.variable('Engine.engine.throttle');

// Subscribe with an optional per-subscriber polling period (20..60_000 ms)
const stop = throttle.subscribe(
  (view) => {
    slider.value = String(view.value ?? 0);
    slider.disabled = !view.can_write;
    slider.title = view.why?.message ?? view.note ?? '';
  },
  { periodMs: 20 },
);

// Single-step write (stages 1-4 combined)
const result = await throttle.write(40);
console.log(result.applied_at_ms, result.late);
stop();
```

The `view` passed to `subscribe()` is a `VariableView`: it carries `info` (`VariableInfo | null` — `type`, `role`, `writable`, `builtin`, `description`, `enum`, etc., or `null` if not yet discovered), `current_value` (the latest confirmed measured value from the current run, ECU generation, and active ECU connection—preserving `0` and `false` and never reflecting pending or in-flight writes; `null` while disconnected, awaiting post-restart/reconnect samples, held at `0 ms`, resuming from pause, or without `sample-provenance-v1`), `value` (the last observed historical reading, useful when inspecting ended, paused, or offline state) and coalesced `display_value` (`pending -> sending -> queued -> confirmed value`, useful so custom inputs do not briefly snap back to the old `value` while a write is in flight), `text`, the unit and range, the time it was read, `condition` / `stale` / `note` / `peer_connected` / `availability`, and whether (and why not) it can be written. While paused at a confirmed stop point, `view.condition.kind === 'paused'` sets a non-null `view.note` (`'the value at the paused time'`) while `view.stale` remains `false`, so check `condition.kind` (`'live' || 'paused'`) rather than treating `view.note !== null` alone as stale. For write state, `view.write_phase` is the 6-phase string (`'idle' | 'sending' | 'queued' | 'applied' | 'not-applied' | 'unknown'`) suited for badges/text, whereas `view.write_status` is the structured `WriteStatus` object (`{ kind, seq?, value?, at_ms?, code?, message? }`). To enumerate all peers and variables of a run, read `front.peers` (or `getLowClient(front).variables.state` from `@vehicle-sil/gui-client/low`).

**Four-stage write API (`enqueue()` + `applied()` / `write()`)**:

- **`enqueue(value, options?): Promise<QueuedWrite>`**: completes stages 1 + 2 — the GUI server validates the write, registers it in FIFO `seq` order, and waits on the launcher Control Server (`WAIT_FOR_QUEUED`) until the ECU has queued it (or settled it immediately). Rejects immediately with `ActionError` if refused or terminally failed (`invalid`, `busy`, `late`, `rejected`, `cancelled`, ...). For `rejected` and `cancelled`, `ActionError.outcome` is `'refused'` (`phase: 'not-applied'`) only when `applied_writes === 0`; when `applied_writes` is `null` (unknown) or a positive count (partial apply), `outcome` is `'unknown'` (never coerced to `'not-applied'`).
- **`queued.applied(waitOptions?): Promise<WriteResult>`**: completes stages 3 + 4 — resolves with `{ run_id, seq, peer, name, value, applied_at_ms, late }` once the ECU applies the write in a step, or rejects with `ActionError`. While the run is stationary paused without virtual-time progression, `applied()` rejects immediately with `ActionError('run-paused', ..., 'refused')` unless you pass `{ allowPausedWait: true }`.
- **`write(value, options?): Promise<WriteResult>`**: runs `enqueue()` and `applied()` under a single real-time `timeoutMs` budget. While the run is stationary paused, `write()` rejects immediately with `ActionError('run-paused', ..., 'refused')` (sending 0 HTTP requests) unless `{ allowPausedWait: true }` is passed—use `enqueue()` -> `step()` / `runUntil()` -> `applied()` when stepping while paused (see Recipe 3 below), or `{ allowPausedWait: true }` when another actor will advance time.
- **Queued value on `VariableView.write_status` (`WriteStatus`)**: while a write is queued in the ECU before the next step (for example while `paused`), `view.write_status` is `{ kind: 'queued', seq, value }` (`value: WriteValue | null`), so paused test UIs can display pending queued inputs directly from `VariableView` / `front.variables()` without maintaining a client-side shadow queue.
- **Atomic multi-variable writes on `Front` (`enqueueVariables` / `writeVariables`)**: `front.enqueueVariables(writes, options?): Promise<FrontQueuedOperation>` and `front.writeVariables(writes, options?): Promise<OperationView>` accept flat `'Peer.variable'` maps (`FlatVariableWrites`, e.g. `{ 'Engine.e.throttle': 50, 'Brake.b.pedal': 0 }`) and reject nested objects, arrays, or prototype-pollution keys (`__proto__`, `constructor`, `prototype`) with `ActionError('invalid-argument', ..., 'refused')` (without polluting `status.problem`).
- **`FrontWriteOptions` & `FrontWriteAppliedOptions`**: `FrontWriteOptions` accepts `{ target?, atMs?, late?: 'reject' | 'apply', timeoutMs?, keepalive?, signal? }`; `FrontWriteAppliedOptions` (used by `write()` / `writeVariables()`) also accepts `allowPausedWait?: boolean` (and `queued.applied(options?)` accepts `WriteAppliedWaitOptions`: `{ timeoutMs?, allowPausedWait?, signal? }`). Unknown keys reject immediately with `ActionError('unknown-field', ..., 'refused')`.
- **Single real-time budget & stationary-pause refusal (`timeoutMs`, `allowPausedWait`)**: default `WRITE_TIMEOUT_MS` (10,000 ms). Must be a finite number `> 0` (`Infinity` is rejected with `invalid-argument`). On high-level `Front` writes (`write()`, `writeVariables()`, and `queued.applied()`), `timeoutMs` is a single real-time wall-clock deadline shared across enqueue and apply, WebSocket disconnects immediately settle in-flight operations as `ActionError('disconnected', ..., 'unknown')` (preserving any known `operation`), and stationary-paused runs reject immediately with `'run-paused'` unless `{ allowPausedWait: true }` is set (still bounded by real-time `timeoutMs` and disconnect). Low-level `client.variables` retains virtual-time-aware paused watchdog suspension (see [docs/gui-client-low-level.md](../../docs/gui-client-low-level.md)).
- **Polling rate and boundary**: the first `subscribe()` starts watching the variable and the last unsubscribe stops it (there is no `close()`). Passing `{ periodMs }` temporarily promotes the variable to the shortest active interval among subscribers and restores the slower interval when that subscriber unsubscribes. When `batchMs` is omitted, the WebSocket batching interval automatically tracks the shortest active watch period (down to `20` ms) and restores to `100` ms on close. Lowering `watchPeriodMs` / `periodMs` to `20` ms improves live UI responsiveness, but latest-value polling does **not** guarantee capturing pulses shorter than 20 ms; use `--timeline` or `Spy` for deterministic step-accurate capture (see "[Live polling vs deterministic capture](../../docs/gui.md#live-polling-vs-deterministic-capture)" in `docs/gui.md`).
- **`writeLatest(value, options?): void` and `bindRange(input, options?): () => void`**: `writeLatest()` is a single-slot coalescing write for continuous UI controls (`{ target?, atMs?, late?, signal? }`). It returns `void` and silently ignores the call without sending when `signal?.aborted`, when the client cannot write (offline, disconnected, closed, rejected, or incompatible), when `options.target` is omitted with no active target (`front.status.get().target === null`), when `options.target` mismatches the active run, when the variable is blocked (`view.block !== null`), or when peer target identity is missing (passing explicit `{ target: null }` throws `ActionError('invalid-argument', ..., 'refused')` synchronously). Do not display a "sent" or "applied" confirmation immediately after calling `writeLatest()`; subscribe to `view.write_phase` (and `view.write_status` / `view.problem`) instead. For continuous `<input type="range">` sliders, prefer `variable.bindRange(input, { signal?, periodMs?, commitOn?, onInput?, manual? })` paired with `front.createManualInputs()` (`manual`): it locks `min`/`max`/`step`/`value` mid-drag, pins run and peer identity across pointer/keyboard gestures, and avoids double-sending on trailing `change` events.
- **Held inputs and reentrancy**: pass `{ keepalive: true }` from a `pagehide` handler for held-control release writes, and avoid triggering unguarded reentrant writes inside `subscribe()`. See "[Held inputs, reconnect recovery, and bus observation](../../docs/gui-custom-screen.md#held-inputs-reconnect-recovery-and-bus-observation)" in `docs/gui-custom-screen.md`.

### Connecting outside and editing configuration files

- **External buses**: call `await client.connections({ network })` when the user opens a target picker (starts that network's bridge on the server host), check an intent with `await client.check({ connect: { ETH_EXT: target }, time_policy: 'free' })`, start with `client.run.start(intent)`, and observe live bridge health on `client.outside`.
- **Configuration text editing**: read saved text and its SHA-256 stamp with `await client.readConfig({ file })`, validate unsaved edits without starting ECUs via `await client.check({ variant }, { file, text })`, refresh cached `--describe` metadata after rebuilding ECUs with `await client.describeAgain({ file, variant })`, and save atomically with `await client.saveConfig({ file, text, stamp })`.

### Reusable view helpers, panels, and timeline analysis

- **Launch conditions and target speed**. Pass the target from `const speed = front.createSpeedPreference()` to `const draft = front.createLaunchDraft({ preferredSpeed: speed.preferred })`. Use `draft.get().canEdit` for configuration fields, `draft.start()` for a fresh run and `draft.resetRun(target)` for Reset. Reset checks the target's launch conditions before stopping it and starts only against that same registration. It uses the current start-paused setting and target speed. Static scenarios cannot start paused.
- **Synchronized multi-variable group (`front.variables(refs, { periodMs? })`)**: returns a lazy, ref-counted `Readable<VariableGroupSnapshot<M>>` watching a named map of `"ECU.variable"` strings or `{ peer, name }` refs under a **single** underlying watch subscription (opening zero server watches until subscribed). Subscribing with `{ immediate?, signal? }` invokes `listener(snapshot)` once per `values` frame with `{ run, run_id, sim_ms, paused, values, views }` (reflecting live binder write states and aligned pause stop points), avoiding cross-variable tearing and callback-ordering bugs.
- **Live waveforms (`createWaveforms`, `toWaveformSegments` in `@vehicle-sil/gui-client/ui`)**: `createWaveforms(frontOrClient, options?)` accepts either a `Front` or a `GuiClient` and keeps ring-buffered `HistoryPoint` arrays (600 points per signal by default) in selection order across run resets. Pass `"ECU.variable"` strings or `{ peer, name }` `VariableRef` objects to `waves.setSignals(refs)`. The client records upstream continuity breaks directly on `HistoryPoint` (`gapBefore?: true`, `gapKind?: WaveformGapKind`, where `WaveformGapKind` is `'peer-change' | 'peer-disconnected' | 'resync' | 'unavailable'`) across ECU stop/restart, generation changes, unavailable windows, and WebSocket resyncs while remaining continuous across Pause, Step, and Resume. Pass `points` to `toWaveformSegments(points, { fromMs?, toMs?, booleanAsNumber? }?)` to split contiguous virtual-time (`sampleMs`) segments across `gapBefore`, `null`, non-finite values, and non-monotonic timestamps without maintaining a custom gap tracker (never plot against wall-clock `Date.now()` / `performance.now()`, and render 1-point segments as discrete dots rather than bridging across gaps). `createWaveforms` is a recent live display buffer (reset on run switch and subject to polling cadence), not a persistent recording—for full recorded virtual-time series after a run, start with `record: [...]` and fetch `front.timeline()`.
- **Typed variable editor (`createVariableEditor` in `@vehicle-sil/gui-client/ui`)**: `createVariableEditor(front, ref, { periodMs?, visible? }?)` binds a typed editor to `"ECU.variable"` or `{ peer, name }`, validating numeric, boolean, and enum writes against `VariableInfo` (`visible` defaults to `false`; call `editor.setVisible(true)` or pass `{ visible: true }`, and call `editor.close()` when done).
- **Momentary press-and-hold controls (`createMomentary`, `bindMomentary` in `@vehicle-sil/gui-client/ui`)**: `createMomentary(front, ref, { on?, off?, allowWhilePaused?, periodMs?, onError? }?)` provides a DOM-independent `MomentaryControl` (`state`, `press(source?)`, `release(source?, { keepalive? }?)`, `releaseAll({ keepalive? }?)`, `close()`) with multi-source reference counting, target-pinned serialized `VariableBinder` writes (recording final release once, refusing re-press until `off` is accepted, and never sending automatic compensating `off` writes after disconnect or uncertain `on` — instead surfacing `state.release_unconfirmed: true`), safe release on pause/close, and target/compound-gated `keepalive: true` release on `pagehide`. In browsers, `bindMomentary(control, element, { activeClass?, syncDisabled?, releaseOnPageExit?, pointerCapture?, keys?, keyTarget?, shouldHandleKey? }?)` wires pointer capture, keyboard shortcuts, `blur`/`visibilitychange`/`pagehide`, and `active`/`disabled` state sync, returning an idempotent `unbind()` function (see Recipe 6 below).
- **Run-targeted action buttons (`bindActionButton` in `@vehicle-sil/gui-client/ui`)**: `bindActionButton(front, button, { scope?, peer?, isValid?, signal?, onCommit, onError? })` shares the gesture-pinning core of `<vsil-run-controls>` / `<vsil-time-controls>`: it pins `(instance, run_id)` (plus link epoch for `scope: 'run'`, confirmed pause stop point for `scope: 'point'`, and optional `{ incarnation, connection_id }` when `peer` is set) from press start (`pointerdown` / `keydown` / associated `<label>`) through activation, suppresses held-key repeats, and removes all listeners on `unbind()` or `signal` abort. Use `scope: 'same-run'` for Stop / Force Stop so disconnect/reconnect on the same Run still commits, and `scope: 'point'` for paused Step / Resume (`onCommit` receives the pinned `ActionButtonPin` directly usable with `manual.step(ms, pin)` / `manual.resume(pin)`). `bindActionButton` requires an active Run target (`pin.target !== null`; do not use it for idle Start Run buttons), and buttons inside a `<form>` must set `type="button"` so native form submission does not also fire.
- **Numeric inputs (`bindNumberInput` in `@vehicle-sil/gui-client/ui`)**: `bindNumberInput(front, ref, { input, form?, submit?, manual?, min?, max?, step?, periodMs?, syncDisabled?, syncBounds?, signal?, onInvalid?, onError?, onCommit? })` shares the exact draft-preservation, full-width numeric normalization, range/integer validation, `<form>` submit (preventing Enter/blur/change double-submits while allowing intentional same-value re-submits), held-Enter repeat guard, IME guard, run-boundary & pause-epoch invalidation (preventing trailing keystrokes from concatenating onto restored values), and `ManualInputs` staging (`manual.stage()` + `variable.enqueue()`, preserving `pendingTarget` / `discardPending` and reporting immediate write failures via `onError`) core of `<vsil-number>`. Prefer `<input type="text" inputmode="decimal">` for consistent full-width normalization and safe-integer handling.
- **Scenario case and parameter helpers (`@vehicle-sil/gui-client/ui`)**: `checkSelectionGuidance(check)`, `caseOptionsFor(scenario, variant)`, `buildScenarioParamRows(scenario, overrides, drafts)`, `parseScenarioParamText(raw, control, type, resolvedValue)`, `controlKindFor(...)`, `coerceSelectParamValue(...)`, `normalizeProvenance(...)`, `formatParamValue(...)`, and `isParamRecord(...)` (with types `SelectionGuidance`, `CaseOption`, `ParamControlKind`, `ParamInvalidReason`, `ParamProvenance`, `ParamRow`, and `ScenarioParamParseResult`) build typed parameter override and case-selection UIs directly from `CheckResult`, rejecting integer literals outside JavaScript's safe integer range (`[-9007199254740991, 9007199254740991]`) without silent rounding or string fallback.
- **Per-bus gate helpers (`@vehicle-sil/gui-client/ui`)**: `ECU_CONNECTED_VARIABLE`, `ECU_BUS_PREFIX`, `BUS_GATE_MODES`, `busGateVariableName(network, axis)`, `parseBusGateVariable(name)` (uses `lastIndexOf('.')` after `ecu.bus.` so dotted `<net>` names work), `isBusGateVariableName(name)`, `discoverPeerBusGates(peers)`, `discoverBusGateNetworks(peers, filter?)`, `computeBusGateState(ecuConnected, busConnected, busTx, busRx)`, `busGateWritesForMode(network, targetMode)`, and `createBusGates(front, options?)` (with types `BusGateAxis`, `BusGateTargetMode`, `BusGateMode`, `ParsedBusGateVariable`, `BusGateNetwork`, `PeerBusGates`, `BusGateState`, `BusGateFilter`, `BusGatesController`, `BusGatesOptions`, `BusGatesSnapshot`, `BusGateRowState`, `BusGateTargetPin`, `BusGateSelectOptions`, `BusGateBindButtonOptions`, `BusGateWriteQueued`, and `BusGateWriteOutcome`) discover and control per-ECU/per-bus directional gates (`ecu.bus.<net>.{connected,tx,rx}`) via atomic multi-variable `POST /api/write` batches:
  - `'rx-cut'` (`{ connected: true, tx: true, rx: false }`, labeled `Cut RX (TX safe)`) blocks incoming frames while keeping `TX` active so receive-timeout tests do not stall sender `TxConfirmation` mailboxes. The other modes are `'connected'` (`connected=true, tx=true, rx=true`), `'tx-cut'` (`connected=true, tx=false, rx=true`), and `'disconnected'` (`connected=false, tx=true, rx=true`).
  - `computeBusGateState()` computes 3-valued `effectiveTx` / `effectiveRx`, sets `overriddenByEcu: ecuConnected === false` when the parent ECU-wide gate cuts all buses, and keeps `mode` reflecting the underlying `ecu.bus.<net>.*` configuration so UIs can warn about the parent override without hiding the per-bus setting.
  - `createBusGates(front, { peer?, network?, gates?, periodMs?, visible?, onWriteQueued?, onWriteResult? })` shares the DOM-free watch lifecycle (`setVisible()`, `setGates()`, `close()`), boundary resets, per-peer target pinning (`captureTarget()` / `isTargetCurrent()`, invalidating held presses across run switches, reconnects, and same-name ECU restarts including same-batch round trips), `WriteBlock` evaluation, no-op suppression, atomic 3-variable batch dispatch (`selectMode()`), passive settlement (staying `queued` while paused without wall-clock timeouts and distinguishing `applied`, `not-applied`, and `unknown`), and gesture-pinned `<button>` binding (`bindButton(button, { peer, network, mode, isValid?, onCommit?, onError?, signal?, root? })`) used by `<vsil-bus-gates>` and custom screens. Re-binding the same `<button>` automatically unbinds the previous binding first, calling `close()` automatically unbinds all bound buttons, and calling `bindButton()` after `close()` or `front.close()` (or with an aborted `signal`) safely returns a no-op cleanup.
- **Per-peer Start/Stop UI helpers (`createPeerOpTracker`, `createPeerControlView`, `parseExplicitInitialInputs` in `@vehicle-sil/gui-client/ui`)**: `createPeerOpTracker(front)` tracks one transient in-flight slot per peer (`get(peer)`, `isBusy(peer)`, `subscribe(listener)`, `start(peer, target, options?)`, `stop(peer, target, peerTarget, options?)`, `clearProblem(peer?)`, `close()`), suppressing duplicate submissions while an HTTP request is in flight, surfacing `refused` vs `unknown` `PeerOpProblem` diagnostics, clearing slots on run switch/end/`close()`, and retiring stale stop diagnostics when a replacement peer generation appears. `createPeerControlView(front, { tracker?, filterPeer? })` adds a structurally deduplicated operability view (`state: Readable<PeerControlSnapshot>` with `blocked`, `peers`, `peer(name)`, and per-row monotonic `launchEpoch`) combining link/run/scenario state, variable readiness, launcher launching transitions, standby/controllability check evidence, and tracker state—plus `captureAction(peer)` / `isActionCurrent(pin)` (invalidating across run switches, reconnects, same-WS `hello` resyncs, peer generation swaps, and same-batch transient `started`/`joined` transitions), `executeAction(pin, startOptions?)` (re-checking `isActionCurrent(pin)` immediately before dispatch), `clearProblem(peer?)`, and `bindButton(button, { peer, startOptions?, isValid?, onCommit?, onResult?, onError?, signal?, root? })` (`PeerControlBindButtonOptions`, emitting `PeerActionOutcome`). When `options.tracker` is omitted, `createPeerControlView(front)` creates an internal `PeerOpTracker` and disposes it automatically on `view.close()`; when a shared `tracker` is supplied, ownership stays with the caller (`view.close()` never closes it). `startOptions` accepts either static `PeerStartOptions` or a commit-time callback returning `PeerStartOptions | null | undefined` (returning `null` cancels Start with 0 HTTP requests, and validity/disabled/liveness are re-checked after the callback). Re-binding the same `<button>` automatically replaces the previous binding, `view.close()` unbinds all buttons bound through that view, and `onResult`/`onError` exceptions are isolated to the client error sink. Server-only dynamic refusals (`run-not-eligible`/`unsupported-run` after fixed-scenario handover, `not-running` while held at `t=0` or before initial ECUs finish joining, `address-conflict`, `ineligible-peer`, `unknown-participant`, `target-not-running`, `step-in-progress`, `launcher-unsupported`, pre-event/waiting-limit `peer-op-busy`, `admin-required`, and `unknown` outcomes) remain outside client-side prediction and surface through `op.problem` and `onResult`. `parseExplicitInitialInputs(rawText)` parses newline- or comma-separated `"var=value"` entries into `{ ok: true, inputs }` (booleans and finite numbers typed; other tokens kept as strings for server-side enum validation) or `{ ok: false, message }`.

```ts
import { connect } from '@vehicle-sil/gui-client';
import { createBusGates, createPeerControlView } from '@vehicle-sil/gui-client/ui';

const front = await connect();
const peerBtn = document.querySelector<HTMLButtonElement>('#peer-engine')!;
const rxCutBtn = document.querySelector<HTMLButtonElement>('#can1-rx-cut')!;

// Omit `tracker` to let `PeerControlView` own and dispose an internal `PeerOpTracker`.
const peerView = createPeerControlView(front);
const busGates = createBusGates(front);

const unbindPeer = peerView.bindButton(peerBtn, {
  peer: 'Engine',
  startOptions: () => ({ keepInputs: 'all' }),
  onResult: (outcome) => {
    if (!outcome.ok) console.error(outcome.peer, outcome.error.code, outcome.error.outcome);
  },
});
const unbindBus = busGates.bindButton(rxCutBtn, {
  peer: 'Engine',
  network: 'CAN1',
  mode: 'rx-cut',
});

// Unbind individual buttons or call close() to unbind every button registered on each controller.
unbindPeer();
unbindBus();
peerView.close();
busGates.close();
```

- **Direct Vector XL diagnostics controller (`createDirectDiagnostics` in `@vehicle-sil/gui-client/ui`)**: `createDirectDiagnostics(front, { open?, signal? })` wraps `front.direct` in an on-demand state controller (`setOpen()`, `load()`, `refresh()`, `prepare()`, `cancel()`, `start()`, `stopAll({ includeRun?, plan? })`, `close()`) without periodic polling timers or WebSocket extensions. It refreshes only on panel open, action completion (`start()` / `stopAll()`), manual refresh (`load()` / `refresh()`), and reconnect while open—so changes from another screen or external child exits are reflected on the next refresh or action (and stale targets submitted to `stopAll()` receive server `409 selection-stale` without auto-retry). One-shot channel preparations are consumed synchronously on `start()`, stale/out-of-order responses are discarded, `stopAll()` keeps stop-request acceptance (`request`) distinct from hardware/process release (`release`, `allDirectReleased`), and direct targets survive normal SIL Run stops.
- **Unregistered diagnostic peers (`diagnosticPeers` in `@vehicle-sil/gui-client/low`)**: `diagnosticPeers(getLowClient(front), pin)` (expects a low-level `GuiClient`, not `Front`) returns `{ definitions(), prepare(def), attach(selection_id, assignments), stop(target) }` over `POST api/runs/{run_id}/peers/{definitions,prepare,attach,stop}`. Capture `pin` (`RunInputPin`) from the same client via `front.createRunInputLifetime().capture()` (or `manual.capture()`)—a plain `{ target, ready }` object lacks the internal origin symbol and rejects with `Error('Run changed')`—and pass `attach()`'s `DiagnosticTarget` (`{ peer, connection_id, incarnation }`, not `RunTarget`) to `stop(target)`. Calls stay pinned to that run, `ready` state, and connection epoch, rejecting with `Error('Run changed')` on any change or reconnect without retargeting or retrying.
- **Custom dashboard panels (`@vehicle-sil/gui-client/panel`, `definePanel`, `mountPanel`, `PanelVariableHandle`, `/vsil/panel.d.ts`)**: custom panel elements loaded by `gui/web` from `panels/*.js` receive `{ front: Front, options: Options, variables: readonly VariableRef[] }` (`DashboardPanelProps`). Register panels with `definePanel(tag, impl)` (or `mountPanel(host, impl)`) so hot-reloading a module never throws `NotSupportedError` when `customElements.get(tag)` is already defined, and read/write bound variables through `PanelVariableHandle` (`get()` snapshot with `enum_label`, `display_enum_label`, `items`, `write_phase`, `can_write`, `problem`; `subscribe(fn, { periodMs?, immediate?, signal? })`, `writeLatest()`, `enqueue()`, `write()`, `bindRange()`). Zero-build panels import `definePanel` from `/vsil/vehicle-sil-gui-panel.mjs` and reference `/vsil/panel.d.ts` for editor types.
- **Headless timeline analysis and offline diffing (`@vehicle-sil/gui-client/timeline`)**: importing `@vehicle-sil/gui-client/timeline` defines `<vehicle-sil-timeline>` when a DOM is present and exports pure functions that also run in DOM-less Node.js: `readTimeline`, `buildModel`, `modelMetadata`, `valueAt`, `diffTimelines`, `earliestDivergenceMs`, `isWallClockVariable`, `decodeJ1939Id`, `filterCanFrames`, `filterEcuEvents`, and `TIMELINE_MESSAGES` (along with `TimelineDocument`, `TimelineModel`, `TimelineVariable`, `TimelineCanFrame`, `TimelineEcuEvent`, `TimelineDiffOptions`, `TimelineDiffResult`, `TimelineScenarioFailureDiff`, `TimelineStepDiff`, `TimelineStepConditionDiff`, `TimelineStepWriteDiff`, `TimelineStepCanEvidenceDiff`, `TimelineStepCanSignalDiff`, `WALL_CLOCK_VARIABLES`, `VehicleSilTimelineElement`, and related types). `diffTimelines(before, after, options?)` compares two timelines (JSON string or parsed document, format 2 or 3) with Python `diff_timelines()` semantics (`{ atol?, rtol?, variables?, participants?, excludeWallClock?, maxVariables?, maxEvents?, maxCan?, maxFaults? }`), excluding `<Participant>.peer.speed` and `<Participant>.peer.app_time_max_us` from series comparisons by default (`excludeWallClock: true`, checked via `isWallClockVariable(fullName)`). Regardless of `variables` / `participants` / `excludeWallClock` filters, it reports both `finalBefore` / `finalAfter` at `commonEndMs` and `lastBefore` / `lastBeforeMs` / `lastAfter` / `lastAfterMs` (last observed value and timestamp within `[0, commonEndMs]`) on `variables.items[]`, and also compares out-of-step scenario failures (`scenarioFailureDiff`) and recorded step verdict evidence (`stepDiffs[]` with `beforeKind`, `beforeText` / `afterText`, `conditionDiffs`, `writeDiffs`, `beforeFailureWrite` / `afterFailureWrite` + variable names, and `canEvidenceDiff` + `signalDiffs`), applying `atol`/`rtol` only to observed values, virtual timestamps, and write values while comparing expected conditions, identifiers, counts, states, and decoded CAN signal strings strictly (distinguishing `boolean` vs `number`, normalizing `-0` to `0`, ignoring `writes[].point` and `can_evidence.{seq, first_seq, last_seq}`, with Python/TypeScript exact integer parity across `-(2^53 - 1) .. (2^53 - 1)`). `earliestDivergenceMs(diff, options?)` returns the earliest finite non-negative virtual timestamp (in ms) across variable series, changed step verdict evidence, out-of-step scenario failures, faults, events, and inline CAN diffs (or `null` when `diff.identical === true` or only non-timed differences such as recording end-time mismatch or added/removed variables exist). On `<vehicle-sil-timeline>`, baseline comparison is supported via `compareSrc` / `compare-src`, `compareData`, `compareFileName` / `compare-file-name`, and `divergenceAt` / `divergence-at` (with read-only getters `loadedTimeline` / `loadedCompareTimeline` and `compareload` / `compareerror` events), setting `compact="false"` disables compact mode and removes the attribute (matching `compact = false`), and `lang` (`'en' | 'ja'` or a language key in `messages`) is supported as both an HTML attribute and a JS property. Inside `<vehicle-sil-timeline>`, the CAN frames drawer switches between **Raw CAN** and **J1939 frames** (`mode: 'j1939'`, 1 frame = 1 row) and shows a 1-line notice banner when raw J1939 TP frames (`0xEC00` / `0xEB00`) are present.
- **CAN query, scrollback, J1939 reconstruction, and row decode cache (`@vehicle-sil/gui-client/can`)**: use `getLowClient(front)` (`getCanSummary`, `queryCanFrames`, `getCanBuckets`, `getCanLatest`, `queryCanJ1939Messages`, `getCanJ1939MessageDetail`) to query live `CanRingLog` or retained `.canlog` history (including C++-reconstructed J1939 single-frame, BAM, and RTS/CTS messages and constituent frames) over HTTP, or wrap them with `createCanQueryController(front, options?)` (`MAX_WINDOW_ROWS` = `4_000`, `DEFAULT_CAN_QUERY_PAGE_SIZE`, `DEFAULT_CAN_SCAN_LIMIT_CHUNKS`, `DEFAULT_CAN_BUCKET_COUNT`). `CanQueryState` tracks symmetric J1939 scrollback and silent-refresh state via `j1939Mode` (`'live' | 'scrollback'`) and `j1939Refreshing` (`boolean`, active during `queryJ1939Latest()` including `silent: true` refreshes, cleared on completion, error, `cancelJ1939()`, or `returnToLive()`). On startup of a live run, `refreshSummary()` updates `summaryFormat` and `networkSummaries` while keeping `state().retention === null` on an initial 0-frame live summary so live WS frame counters are never shadowed at `0` (closed/ended 0-frame summaries still populate `retention`, and stale out-of-order regressions are ignored). Live-tail buffers also cap at `MAX_CLIENT_CAN_FRAMES` (`4_000`), with `createLazyCanFrame`, `decodeJ1939Cached`, `formatCanIdHexCached` (`J1939_DECODE_CACHE_CAPACITY` = `2_048`), and the canonical 3-rule hex prefix matchers `matchesRawCanId(id, extended, query)` and `matchesJ1939Pgn(pgn, pgnHex, query)` avoiding eager formatting and duplicate matching logic. To unify REST inline row summaries (`?decode=summary`) and WebSocket live-tail batch decodes (`POST api/can-codecs/decode-batch`) behind one revision-fenced LRU cache (the same cache used by `/can`), call `createCanRowDecodeCache(options?: { maxEntries?: number; onError?: (error: unknown) => void }): CanRowDecodeCache` (`DEFAULT_DECODE_CACHE_MAX_ENTRIES = 8_192`, `MAX_DECODE_BATCH_ITEMS = 500`): call `cache.syncCodecs(list)`, ingest REST pages via `cache.ingestFramesResponse(resp)` / `cache.ingestLatestResponse(resp)` / `cache.ingestJ1939Response(resp)`, fetch uncached live misses via `await cache.ensureBatch(candidates, front, { maxSignals? })`, read summaries via `cache.getFrame(frame)` / `cache.getJ1939Message(item)` (or keyed with `canFrameRowDecodeKey` / `j1939ItemRowDecodeKey`), and clean up with `cache.clear()` / `cache.dispose()`.
- **CAN/J1939 runtime signal codecs (`decodeCanBatch` in `@vehicle-sil/gui-client/can` & `GuiClient` in `@vehicle-sil/gui-client/low`)**: manage per-network YAML/DBC/JSON signal definitions on `getLowClient(front)` and decode batches via `decodeCanBatch(front, ...)` (all methods accept `CanRequestOptions`: `{ signal?, timeoutMs? }`):
  - `listCanCodecs(network?, options?)` (`GET api/can-codecs` via `buildCanCodecsListPath(network?)`) returns `CanCodecsListResponse` (`{ instance, available, reason, codec_revision?, networks, items, sync_warnings? }`).
  - `registerCanCodec(request, options?)` (`POST api/can-codecs/register`) accepts either a `--root`-relative `{ network, file, format?, mode? }` (`CanCodecRegisterFileRequest`) or uploaded `{ network, filename, text, format?, mode? }` (`CanCodecRegisterTextRequest`), where `format` is `'yaml' | 'dbc' | 'json'` and `.dbc` `mode` is `'auto' | 'raw' | 'j1939'`.
  - `unregisterCanCodec(request, options?)` (`POST api/can-codecs/unregister`) takes exactly one of `{ id }`, `{ network }`, or `{ all: true }` and returns `{ instance, codec_revision?, removed_ids }`.
  - `decodeCanRow(request, options?)` (`POST api/can-codecs/decode`) decodes `{ kind: 'raw', network, can_id, extended, rtr?, data? }` (`CanCodecDecodeRawRequest`) or `{ kind: 'j1939', network, pgn, sa, da?, transport?, status?, expected_length?, data? }` (`CanCodecDecodeJ1939Request`), returning `CanCodecDecodeResponse` (`status`: `'decoded' | 'unmatched' | 'transfer_incomplete' | 'payload_too_short' | 'rtr_frame'`, `definition`, `signals[]`).
  - `decodeCanBatch(front, { items, max_signals? }, options?)` (`@vehicle-sil/gui-client/can`) / `getLowClient(front).decodeCanBatch({ items, max_signals? }, options?)` (`POST api/can-codecs/decode-batch`) decodes an array of up to `MAX_CAN_CODEC_DECODE_BATCH_ITEMS` (`2_000`) mixed Raw CAN and/or reconstructed J1939 rows in input order in a single server worker hop, returning `CanCodecDecodeBatchResponse` (`{ codec_revision, items: (CanRowDecodeSummary | null)[] }`; `decodeCanBatch` maps errors to `ActionError` without writing to `status.problem`).
  - **64-bit integer string fidelity**: on `CanCodecDecodedSignal`, `raw`, `raw_min`, and `raw_max` are always validated and returned as exact decimal `string` values (never parsed into JS `number`) so signed/unsigned signals up to 64 bits keep full precision beyond `2^53 - 1`; `raw_hex` provides the hex string and `physical` is `number | null`.
  - **Structured error helpers**: `ServerProblem` and `ActionError` preserve non-null `detail` from server responses. Pass caught errors (`HttpError`, `ActionError`, `ServerProblem`, or wire `{ error }` envelopes) to `extractCanCodecConflictDetail(error)` (`409 codec-conflict` -> `CanCodecConflictDetail` with `conflicts[]`), `extractCanCodecInvalidDetail(error)` (`422 invalid-codec` -> `CanCodecInvalidDetail` with `{ reason, filename, message_name, signal_name, line }`, including DBC `multiplexing-unsupported`), and `isCanCodecUnavailableError(error)` (`503 codec-unavailable`).
- **Saved CAN log Vector ASC export (`exportCan` in `@vehicle-sil/gui-client/can`)**: call `exportCan(front, runId, request?, options?)` (`POST api/runs/{run_id}/can/exports`, mapping errors to `ActionError`; raw `HttpError` is preserved on `getLowClient(front).createCanExport(...)`) on a completed run with a verified `.canlog` sidecar to stage an `.asc` export and receive `CanExportCreateResponse` (`{ instance, run_id, export_id, filename, size_bytes, api_download_path, download_url, scope, report }`, with the 3-axis `CanExportReport`: `execution`, `source_gaps`, `conversion`). Use `download_url` for browser `<a download>` streaming or `api_download_path` (`buildCanExportDownloadPath(runId, exportId)` from `@vehicle-sil/gui-client/protocol`) with Bearer auth from scripts.

## Recipes

### Share manual edits within one screen

For custom HTML/CSS screens without `<vsil-*>`, create one `front.createManualInputs()` per control panel and share it across `bindRange(slider, { manual })`, numeric/preset editors, and the same `ManualInputs`'s `step` and `resume` controls. See the runnable screen in [examples/gui_custom](../../examples/gui_custom/README.md) for ordinary input, explicit immediate send (`enqueue` / `applied`), and momentary press-and-hold (`createMomentary` / `bindMomentary`) side by side.

- Call a `begin…()` function when editing or pressing starts, invoke the returned function once on commit, discard it on cancellation, and call `close()` when leaving the screen.
- For numeric text inputs, submit on `<form>` `submit` (`preventDefault()`) instead of binding both `Enter` and `change` (avoiding double-sends while allowing intentional re-application of the same value via `inputs.write(...)`).
- Only the owner of a dedicated `Front` calls `front.close()`; never close a shared `connect()` or borrowed `session.front`.
- While disconnected (`status.link !== 'online'`), disable ordinary controls and keep allowed **Stop** operable via `lifetime.isSameRun(pin)` whenever `controls.stop.ok` and `status.target !== null`.
- `view.problem` has type `Reason | null` (`{ code, message }` — no `.outcome`); check `view.write_phase` (`'unknown'` / `'not-applied'`) and `ActionError.outcome` (`'refused'` | `'unknown'`). Keep **receipt** (`enqueue()` / `queued`), **application** (`applied()` / `write()`), and **interrupted wait** (`unknown`) distinct, and never infer success from `inputs.write() === true`, HTTP 200, or a matching reading.

```ts
import type { Front, RangeInputLike } from '@vehicle-sil/gui-client';

export function controls(front: Front, slider: RangeInputLike) {
  const inputs = front.createManualInputs();
  const lifetime = front.createRunInputLifetime();
  const throttle = 'Engine.engine.throttle';
  const unbindSlider = front.variable(throttle).bindRange(slider, { manual: inputs });
  return {
    beginEdit() {
      const pin = inputs.capture();
      return (value: number) => inputs.write(throttle, value, pin);
    },
    values: () => {
      const view = front.variable(throttle).get();
      return {
        measured: view.current_value,
        unsent: inputs.pending(throttle),
        writePhase: view.write_phase,
        problem: view.problem, // Reason | null ({ code, message }; no .outcome)
      };
    },
    beginStep() {
      const pin = inputs.capture();
      return () => inputs.step(10, pin);
    },
    beginResume() {
      const pin = inputs.capture();
      return () => inputs.resume(pin);
    },
    beginStop() {
      const pin = lifetime.capture();
      return async () => {
        // Stop remains permitted across WS disconnect when a known target exists.
        if (pin.target && lifetime.isSameRun(pin)) await front.run.stop({ target: pin.target });
      };
    },
    close() {
      unbindSlider();
      inputs.close();
      // Never call front.close() here when Front is shared or borrowed.
    },
  };
}
```

Ordinary edits send immediately while running. Subscribe to `inputs.changes` to redraw unsent edits while paused. Keep measurements (`view.current_value` for current-connection readings or `view.value` for retained history, never `display_value`), local edits (target fixed at edit time), server-queued writes, and 0 ms initial Step-0 parameter inputs distinct. This screen's `inputs.step(ms)` and `inputs.resume()` send only the last edit per variable and wait for every target to accept the batch. Application can follow the time command (for example, a 10 ms step can reflect a throttle edit before engine speed finishes converging over subsequent steps).

Use `inputs.pendingTarget(ref)` (`'none' | 'match' | 'mismatch' | 'unknown'`, re-read on `inputs.changes`, `front.status`, or `front.peers`) to compare a staged edit's pinned peer generation and connection against the currently observed peer roster; `'match'` reflects only the last observed catalog and does not guarantee later write acceptance or ECU application. Call `inputs.discardPending()` to clear all unsent paused edits in the same `ManualInputs` scope—including edits for other ECUs in that scope—at once without sending HTTP requests, advancing virtual time, or disrupting in-flight, queued, applied, or other screens' operations.

| Input path                                                                    | While paused (normal pause after Step 0)                                                                                                                                                | While running                                                                                                        | Flushed / sent by                                                                                                                                       |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary (`bindRange(input, { manual })`, `inputs.write(ref, value, pin?)`)   | Buffers locally in this `ManualInputs` scope (0 write requests while editing; Step-0 `parameter` variables send immediately)                                                            | Sends an immediate latest-value write (`writeLatest`)                                                                | `inputs.step(ms, pin?)` or `inputs.resume(pin?)` of the **same** `ManualInputs` scope (another screen's Step discards local edits without sending them) |
| Low-level stage (`inputs.stage(ref, value, pin?)`)                            | Buffers locally and returns `'staged'` (or `'refused'`)                                                                                                                                 | Returns `'running'` without sending (for callers continuing an immediate editor path)                                | `inputs.step(ms, pin?)` or `inputs.resume(pin?)` of the same scope                                                                                      |
| Explicit immediate send (`variable.enqueue(value)` / `variable.write(value)`) | `enqueue()` queues immediately on the ECU (applied on next virtual-time advance); `write()` rejects with `ActionError('run-paused', ..., 'refused')` unless `{ allowPausedWait: true }` | `enqueue()` confirms receipt; `write()` waits for ECU application                                                    | Direct API call (bypasses `ManualInputs` local pause buffer)                                                                                            |
| Momentary (`createMomentary` + `bindMomentary`)                               | Releases on `running -> paused` by default (pass `{ allowWhilePaused: true }` to allow holding while paused)                                                                            | Writes `on` while held and `off` on release / blur / hide / page exit; surfaces `release_unconfirmed` if unconfirmed | Direct serialized `enqueue()` (bypasses `ManualInputs`)                                                                                                 |

For the full lifecycle, pair `front.run.start({ start_paused: true }, { waitUntil: 'ready' })` with one `ManualInputs` scope per screen (see the [Angular screen-scoped service example](#angular)), observe results with `run.stepAndRead(...)` or `front.variables(...)`, stop with `run.stop()`, and start a fresh run with `front.run.start(...)`. Edits expire on another screen's progress, disconnect, run change or disposal; a pre-dispatch (0-POST) refusal at the same pause keeps or restores the draft with its original pinned targets (call `inputs.discardPending()` to clear a persistently refused draft), whereas a write already sent to the server and refused is not automatically repeated on a later Step or Resume. A partial refusal or uncertain admission halts progress without automatic retries; an accepted subset keeps tracking and can still settle on the next advance. When batch receipt succeeds but the follow-up Step or Resume fails, `inputs.queuedFailure` reports `{ op, error, timeOutcome }` where `timeOutcome` reflects whether this screen's time command itself was `'refused'` (without guaranteeing another screen did not advance time) or `'unknown'`. Check the operation and clock before editing again. Momentary actions, Step-0 parameters and explicit `enqueue`, `write`, `front.time.step` and `stepAndRead` calls bypass this buffer.

### 1. Discover variables before starting a run (`client.check()`)

`client.check()` runs `vehicle_sil_launch check --json` before any run starts and returns each participant's `--describe` variable metadata, including `builtin` (`true` for automatic variables such as `ecu.connected`, `peer.*`, `j1939.*`, `can.*`, `lin.*`, `eth.*`; `false` for variables declared by your ECU).

```ts
import { connect } from '@vehicle-sil/gui-client';

const token = '<printed-token>'; // or null for --no-auth
const client = await connect({ baseUrl: 'http://127.0.0.1:8765/', token });
try {
  const checked = await client.check();
  for (const participant of checked.participants) {
    const vars = participant.variables ?? [];
    const appVars = vars.filter((v) => !v.builtin);
    const builtinVars = vars.filter((v) => v.builtin);
    console.log(participant.name, {
      app: appVars.map((v) => `${v.name} (${v.type}, ${v.causality}, ${v.unit})`),
      builtin: builtinVars.map((v) => v.name),
    });
  }
} finally {
  client.close();
}
```

### 2. Wait for a newly started run to pause

Use `start_paused: true` with `waitUntil: 'ready'` when you need the new run's actual initial stop point (`paused`, `holding`, `paused_at_ns === 0n`) and its C++-proven initial variable catalog (`initial.ready`) before continuing—no manual `sleep()`, polling, or retry loop is needed (values before Step 0 may legitimately remain `waiting`).

```ts
import { connect } from '@vehicle-sil/gui-client';

const token = '<printed-token>'; // or null for --no-auth
const client = await connect({ baseUrl: 'http://127.0.0.1:8765/', token });
try {
  const run = await client.run.start(
    { start_paused: true },
    {
      waitUntil: 'ready',
      timeoutMs: 30_000,
    },
  );
  console.log(run.run_id, run.status.get().state);
  await run.stop();
} finally {
  client.close();
}
```

### 3. Deterministic writes while paused (`enqueue()` -> `step()` / `runUntil()` -> `applied()`)

Because `enqueue()` waits until the ECU has actually queued the command (`WAIT_FOR_QUEUED`), you never need fixed `sleep()` delays or infinite timeouts before calling `step()` or `runUntil()`.

```ts
import { connect } from '@vehicle-sil/gui-client';

const token = '<printed-token>'; // or null for --no-auth
const client = await connect({ baseUrl: 'http://127.0.0.1:8765/', token });
try {
  const run = await client.run.start(
    { start_paused: true },
    {
      waitUntil: 'ready',
      timeoutMs: 30_000,
    },
  );
  try {
    const throttle = run.variable('Engine.engine.throttle');

    // Queue a rising and falling pulse while paused (zero sleep required)
    const rise = await throttle.enqueue(80, { atMs: 100 });
    const fall = await throttle.enqueue(20, { atMs: 250 });

    // Advance virtual time deterministically to apply both writes
    await run.time.runUntil(300);

    const [r1, r2] = await Promise.all([rise.applied(), fall.applied()]);
    console.log('applied at:', r1.applied_at_ms, r2.applied_at_ms);
  } finally {
    await run.stop().catch(() => undefined);
  }
} finally {
  client.close();
}
```

How far to run: a write with `atMs` is applied in the first step of the ECU that starts at or after `atMs`, and `applied_at_ms` is the start time of that step. `runUntil(T)` pauses at `T` (rounded up to a multiple of the time step) after the steps that start at `T` have run. So run until at least the start of the step that applies the last write: `atMs` itself when the ECU has a step at that time, otherwise its next step (with a 20 ms step, `atMs: 250` is applied at 260). Here `runUntil(300)` covers both writes. With a target that is too early, the run stops stationary-paused before the write applies, so `applied()` rejects immediately with `'run-paused'` unless you pass `{ allowPausedWait: true }`.

### 4. Record manual writes and replay with handover (`recording()` + `end_ms` + `after_scenario: 'pause'`)

After stopping a run that applied variable writes, `client.recording()` returns scenario YAML (`vehicle_sil_scenario: 2`) with a finalized top-level `end_ms` equal to the recorded run's end virtual time (mid-run calls omit `end_ms` so replay ends at the last `set` step). Save that YAML under `scenarios/` next to the configuration file via `client.saveScenario(...)` and replay it with `after_scenario: 'pause'` to inspect or continue manually on the same run without restarting ECUs.

```ts
import { connect, until } from '@vehicle-sil/gui-client';

const token = '<printed-token>'; // or null for --no-auth
const client = await connect({ baseUrl: 'http://127.0.0.1:8765/', token });
try {
  // 1. After a recorded run has ended, export its scenario YAML (includes finalized end_ms)
  const rec = await client.recording();
  if (!rec?.yaml || rec.writes === 0) throw new Error('No applied writes recorded');
  console.log(`recorded ${rec.writes} writes, end_ms=${rec.end_ms}`);
  await client.saveScenario({ file: 'scenarios/recorded.yaml', text: rec.yaml, overwrite: true });

  // 2. Discover the saved scenario via the server and replay it with handover to manual pause
  const list = await client.scenarios();
  const saved = list.find((s) => s.path.endsWith('recorded.yaml'));
  if (!saved) throw new Error('recorded.yaml not listed under scenarios/');

  await client.run.start({ scenario: saved.path, after_scenario: 'pause' });
  await until(client.scenario, (sc) => sc?.handed_over === true, { timeoutMs: 30_000 });
  console.log('handed over at ms:', client.scenario.get()?.over_at_ms);

  // 3. Writes and time controls are now unlocked on the same run
  const q = await client.variable('Engine.engine.throttle').enqueue(0);
  await client.time.step(100);
  await q.applied();
} finally {
  await client.run.stop().catch(() => undefined);
  client.close();
}
```

### 5. Tune live polling cadence and watch variable groups (`front.variables()`, `periodMs`, `batchMs`)

The default 100 ms polling and 100 ms batching keep background overhead low. When `batchMs` is omitted (including `await connect()` in `--web` screens), opening a shorter watch (`{ periodMs: 20 }`) automatically shrinks WebSocket batching to match and restores 100 ms when the watch closes. Subscribe to **both** `client.variables(...)` and `client.status.subscribe()` so the display updates on variable snapshots as well as run-status transitions that occur before the variable snapshot changes (such as `ended` -> next run `starting`), while clearly distinguishing **waiting for first sample**, **live**, **paused**, **stale** (e.g., ECU disconnected with a cached value), **final value of ended run**, **ended (no sample)**, and **next run** (treat `status.run_id` as an opaque string and compare/display it in full rather than truncating to a leading prefix, since consecutive runs can share the same prefix):

```ts
import '@vehicle-sil/gui-client/elements';
import type { VariableGroupSnapshot } from '@vehicle-sil/gui-client';

// Omitting batchMs automatically shrinks batching to 20 ms while the watch below is active
const client = document.querySelector('vsil-session')!.front;

const SIGNALS = {
  speed: 'Engine.engine.speed',
  throttle: 'Engine.engine.throttle',
} as const;

let latestSnap: VariableGroupSnapshot<typeof SIGNALS> | null = null;
const seenRuns: string[] = [];
let lastLine = '';

function render(): void {
  if (!latestSnap) return;
  const status = client.status.get();
  const runId = status.run_id;
  if (runId !== null && seenRuns.at(-1) !== runId) {
    seenRuns.push(runId);
  }
  const isNextRun =
    seenRuns.length > 1 || (seenRuns.length >= 1 && status.run === 'starting' && runId === null);

  const { sim_ms, paused, values, views } = latestSnap;
  const speedView = views.speed;
  const condition = speedView.condition;
  const runLabel = runId ?? 'no-run'; // Display full opaque run_id; do not prefix-truncate.
  const speedText = speedView.text
    ? speedView.unit
      ? `${speedView.text} ${speedView.unit}`
      : speedView.text
    : '—';

  let line: string;
  if (status.run === 'starting' || status.run === 'waiting') {
    const label = isNextRun ? 'next run: waiting for first sample' : 'waiting for first sample';
    line = `[${runLabel}] ${label}: —`;
  } else if (status.run === 'ended' || status.run === 'crashed' || condition.kind === 'ended') {
    if (speedView.text) {
      const label =
        status.run === 'crashed' ? 'last value before crash' : 'final value of ended run';
      line = `[${runLabel}] ${label}: ${speedText}`;
    } else {
      const label = status.run === 'crashed' ? 'crashed (no sample)' : 'ended (no sample)';
      line = `[${runLabel}] ${label}: —`;
    }
  } else if (condition.kind === 'waiting') {
    const label = isNextRun ? 'next run: waiting for first sample' : 'waiting for first sample';
    line = `[${runLabel}] ${label}: —`;
  } else if (condition.kind === 'stale') {
    line = `[${runLabel}] stale (${condition.why}) at ${sim_ms ?? '—'} ms: ${speedText}`;
  } else if (condition.kind === 'paused' || (paused && Boolean(speedView.text))) {
    line = `[${runLabel}] paused at ${sim_ms ?? '—'} ms: ${speedText}`;
  } else if (condition.kind === 'live') {
    const label = isNextRun ? 'live (next run)' : 'live';
    line = `[${runLabel}] ${label} at ${sim_ms ?? '—'} ms: ${speedText} (throttle=${String(values.throttle)})`;
  } else if (status.run === 'none') {
    line = `[${runLabel}] no run: —`;
  } else {
    line = `[${runLabel}] ${status.run} (${condition.kind}): —`;
  }

  if (line === lastLine) return;
  lastLine = line;
  console.log(line);
}

// Subscribe to BOTH client.variables() and client.status: transitions such as ended -> next run starting
// update client.status immediately even while the variable snapshot has not changed yet.
const group = client.variables(SIGNALS, { periodMs: 20 });
const stopWatch = group.subscribe(
  (snap) => {
    latestSnap = snap;
    render();
  },
  { immediate: true },
);
const stopStatus = client.status.subscribe(render);
const stop = (): void => {
  stopStatus();
  stopWatch();
};
// Calling stop() unsubscribes both listeners and restores the default 100 ms batching automatically
```

### 6. Momentary UI buttons (`true -> false`) and `paused` vs `running`

A momentary UI button writes `on` (default `true`) while pressed and `off` (default `false`) on release. Writing this safely by hand is error-prone: rapid presses can reorder concurrent `POST api/write` calls (`false` overtaken by `true`), dragging outside the button without pointer capture misses `pointerup`, tab switches (`visibilitychange`) or `pagehide` can leave the control stuck on, and awaiting `write(...)` while `paused` waits indefinitely for a virtual-time step (`applied()` does not settle while time is stopped). Choose one of two safe patterns:

- **Use `createMomentary()` + `bindMomentary()` (recommended for live buttons and pedals)**: serializes `enqueue()` writes so `on` never overtakes `off`, tracks multi-source holds (pointer + keyboard), captures pointers, releases on `blur` / `visibilitychange` / `pagehide` (`{ keepalive: true }`) and on `running -> paused` without hanging (pass `{ allowWhilePaused: true }` to allow holding while paused), and surfaces `state.release_unconfirmed: true` (never sending an automatic compensating `off`) if released while offline or after an uncertain `on`.
- **Step explicitly while paused**: use `enqueue(true)` -> `client.time.step(stepMs)` -> `applied()`, then `enqueue(false)` -> `client.time.step(stepMs)` -> `applied()` (or schedule both edges with `atMs` + `runUntil()` as in Recipe 3).

```ts
import { connect } from '@vehicle-sil/gui-client';
import { bindMomentary, createMomentary } from '@vehicle-sil/gui-client/ui';

const client = await connect();
const button = document.querySelector<HTMLButtonElement>('#horn')!;

// Option A: press-and-hold momentary control (pointer capture, keyboard, page-exit, serialization, paused release)
const hornControl = createMomentary(client, 'Cab.cab.horn', {
  // Custom values work for pedals/enums too, e.g. { on: 100, off: 0 }
  on: true,
  off: false,
  onError: (error) => console.error(error.code, error.message),
});
const unbind = bindMomentary(hornControl, button, {
  keys: ['Space'],
  activeClass: 'active',
});
// When unmounting: unbind(); hornControl.close();

// Option B: drive a momentary pulse explicitly while paused
const horn = client.variable('Cab.cab.horn');
async function pulseWhilePaused(stepMs: number): Promise<void> {
  const on = await horn.enqueue(true);
  await client.time.step(stepMs);
  await on.applied();

  const off = await horn.enqueue(false);
  await client.time.step(stepMs);
  await off.applied();
}
```

### 7. Query live or retained CAN and J1939 history (`createCanQueryController`, `getLowClient`)

When a run records CAN traffic (`record_can: true`, backed by the C++ `CanRingLog` while live and the retained `.canlog` sidecar after the run), manage live + scrollback state with `createCanQueryController(front)` from `@vehicle-sil/gui-client/can`, export Vector ASC via `exportCan(front, runId)`, or perform direct REST history queries through `getLowClient(front)` from `@vehicle-sil/gui-client/low`:

```ts
import { connect } from '@vehicle-sil/gui-client';
import { createCanQueryController, exportCan } from '@vehicle-sil/gui-client/can';
import { getLowClient } from '@vehicle-sil/gui-client/low';

const front = await connect();
const runId = front.status.get().run_id;
if (runId) {
  // One-shot REST history queries against live CanRingLog or retained .canlog
  const low = getLowClient(front);
  const summary = await low.getCanSummary(runId);
  const page = await low.queryCanFrames(runId, { limit: 100 });
  const j1939 = await low.queryCanJ1939Messages(runId, { limit: 50 });
  const latest = await low.getCanLatest(runId);
  console.log(
    summary.retention.retained_frames,
    page.items.length,
    j1939.items.length,
    latest.entries.length,
  );

  // Stateful live + scrollback controller (borrows Front directly)
  const canQuery = createCanQueryController(front);
  canQuery.setRun(runId);
  await canQuery.refreshSummary();
  await canQuery.queryLatest({}, { pageSize: 200 });
  const stop = canQuery.subscribe((state) => {
    console.log(state.mode, state.frames.length, state.j1939Mode);
  });
  // Clean up on unmount: stop(); canQuery.dispose();
  stop();
  canQuery.dispose();
  void exportCan;
}
```

For inline/batch signal decoding behind one revision-fenced LRU cache, combine this with `createCanRowDecodeCache()` from `@vehicle-sil/gui-client/can` (see `getLowClient(front).getCanBuckets(runId, params?)` and `getLowClient(front).getCanJ1939MessageDetail(runId, seq)`).

When passing live frames from `front.can.get().frames` to external code (`JSON.stringify`, `structuredClone`, `postMessage`, or object spread `{ ...frame }`), copy the 13 public `CanFrame` fields explicitly because computed display fields (`network`, `idHex`, `extended`, `rtr`, `fd`, `dataSpaced`, `j1939`) are lazy prototype getters:

```ts
import type { CanFrame } from '@vehicle-sil/gui-client';

export function copyPublicCanFrame(frame: CanFrame): CanFrame {
  return {
    seq: frame.seq,
    atMs: frame.atMs,
    deltaMs: frame.deltaMs,
    network: frame.network,
    id: frame.id,
    idHex: frame.idHex,
    extended: frame.extended,
    rtr: frame.rtr,
    fd: frame.fd,
    dlc: frame.dlc,
    dataHex: frame.dataHex,
    dataSpaced: frame.dataSpaced,
    j1939: frame.j1939 ? { ...frame.j1939 } : null,
  };
}
```

## Parts (custom elements)

`@vehicle-sil/gui-client/elements` defines the light-DOM custom elements. Pair them with the optional baseline stylesheet (`/vsil/vehicle-sil-elements.css` or `@vehicle-sil/gui-client/elements.css`) for `[hidden]`, `.tabnum`, spacing, `.vsil-caution` vs error styling, 6-phase `[data-write-status]` / `[data-release-unconfirmed="true"]`, and `forced-colors` support. It also dims the value and controls of variable parts with `data-availability="inactive"` (they stay operable; the dimming does not stack with stale, pending-write, disabled, or `forced-colors` states). An ON `<vsil-switch>` stays opaque and uses grayscale to keep its white label legible. To turn off both effects, set `filter: none` on `vsil-switch button` and `opacity: 1` on `:is(vsil-value, vsil-meter, vsil-slider, vsil-number, vsil-select, vsil-switch, vsil-write) :is(output, meter, input, select, button, .vsil-unit)`; see [Styling parts and subscribing to write events](../../docs/gui-custom-screen.md#styling-parts-and-subscribing-to-write-events). Every HTML attribute has a matching camelCase JS property (including boolean `noUnit`, `startPaused`, `recordCan`, `recordEvents`, `freeRun`, `allowWhilePaused`, falsy `value={false}` / `value={0}`, and numeric `stepMs` / `periodMs` / `watchPeriodMs`) so they bind cleanly in plain HTML and in Angular, React, Vue, and Svelte templates.

| Element                  | What it shows or does                                                                                                                                                                                                                                                                                                                                                             | Attributes / JS properties                                                                                                                                                                                                                                                      | Custom events                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `<vsil-session>`         | Scoped session container that owns one `Front` connection, one `LaunchDraft`, and one `SpeedPreference` for descendant parts (auto-closing/disposing on DOM removal)                                                                                                                                                                                                              | `url`, `token`, `watch-period-ms` (`watchPeriodMs`), `file`, `file-mode` (`fileMode`), `client` (prop), `draft` (prop), `speedPreference` (prop), `front` (readonly prop)                                                                                                       | `vsil-status`                            |
| `<vsil-config-select>`   | Configuration file selector synced with the enclosing `<vsil-session>` `LaunchDraft` (or explicit `draft` prop)                                                                                                                                                                                                                                                                   | `value`, `draft` (prop), `client` (prop)                                                                                                                                                                                                                                        | `vsil-config-change`                     |
| `<vsil-status>`          | Connection, run state, virtual time (marked when late), and active problem                                                                                                                                                                                                                                                                                                        | `client` (prop)                                                                                                                                                                                                                                                                 | —                                        |
| `<vsil-run-controls>`    | Start (via `LaunchDraft.start()`, refusing unconfirmed drafts with 0 `POST /api/run`), Free-Run toggle, Stop, Force stop, and optional declarative run-flag checkboxes synced with `LaunchDraft`                                                                                                                                                                                  | `start-paused` (`startPaused`), `record-can` (`recordCan`), `record-events` (`recordEvents`), `free-run` (`freeRun`), `label-start` (`labelStart`), `label-stop` (`labelStop`), `label-force-stop` (`labelForceStop`), `file`, `draft` (prop), `intent` (prop), `client` (prop) | —                                        |
| `<vsil-time-controls>`   | Pause, Resume, Step, Run until, speed selector backed by `SpeedPreference`, deduplicated `.vsil-why`, and distinct `.vsil-caution` / `data-caution` notice                                                                                                                                                                                                                        | `speeds`, `step-ms` (`stepMs`), `label-pause` (`labelPause`), `label-resume` (`labelResume`), `label-step` (`labelStep`), `label-run-until` (`labelRunUntil`), `speedPreference` (prop), `client` (prop)                                                                        | —                                        |
| `<vsil-value>`           | Value with unit and non-live note; bool renders `on`/`off` text                                                                                                                                                                                                                                                                                                                   | `variable`, `period-ms` (`periodMs`), `on`, `off`, `no-unit` (`noUnit`), `quiet`, `client` (prop)                                                                                                                                                                               | —                                        |
| `<vsil-meter>`           | Accessible `<meter>` + `<output>` gauge with explicit/catalog range and stale/ECU-disconnect indicator (`data-stale`)                                                                                                                                                                                                                                                             | `variable`, `period-ms` (`periodMs`), `min`, `max`, `low`, `high`, `optimum`, `no-unit` (`noUnit`), `quiet`, `client` (prop)                                                                                                                                                    | —                                        |
| `<vsil-slider>`          | Numeric slider delegated to `FrontVariable.bindRange()` with target pinning and single-slot coalescing (`commit-on="change"` default, or `commit-on="input"` during drag)                                                                                                                                                                                                         | `variable`, `period-ms` (`periodMs`), `step`, `min`, `max`, `commit-on` (`commitOn`), `quiet`, `client` (prop)                                                                                                                                                                  | `vsil-write-queued`, `vsil-write-result` |
| `<vsil-number>`          | Numeric input (`<input type="text" inputmode="decimal" autocomplete="off">`) with draft preservation (`Escape` reverts, IME-safe `Enter`), run-boundary draft discard, local range/integer validation, and explicit submit button                                                                                                                                                 | `variable`, `period-ms` (`periodMs`), `step`, `min`, `max`, `label`, `quiet`, `client` (prop)                                                                                                                                                                                   | `vsil-write-queued`, `vsil-write-result` |
| `<vsil-select>`          | Dropdown choosing an enum variable's value from its declared enum options (`data-reason="no-enum"` when none) with run-target pinning across native popups                                                                                                                                                                                                                        | `variable`, `period-ms` (`periodMs`), `quiet`, `client` (prop)                                                                                                                                                                                                                  | `vsil-write-queued`, `vsil-write-result` |
| `<vsil-switch>`          | Accessible toggle button (`role="switch"`) for a boolean variable (sets host `data-on="true"` or `"false"` when known) with press-to-click target pinning                                                                                                                                                                                                                         | `variable`, `period-ms` (`periodMs`), `on`, `off`, `quiet`, `client` (prop)                                                                                                                                                                                                     | `vsil-write-queued`, `vsil-write-result` |
| `<vsil-momentary>`       | Press-and-hold button backed directly by `createMomentary` / `bindMomentary`: writes `on` on primary pointer press or non-repeat `Space`/`Enter`, writes `off` on release/blur/hide/unmount/`pagehide` (best-effort `keepalive: true`), and marks `data-release-unconfirmed="true"` when release cannot be confirmed; does **not** emit `vsil-write-queued` / `vsil-write-result` | `variable`, `on`, `off`, `allow-while-paused` (`allowWhilePaused`), `label`, `quiet`, `period-ms` (`periodMs`), `client` (prop)                                                                                                                                                 | —                                        |
| `<vsil-write>`           | Button queuing one value immediately via `enqueue()` (disabled when variable already equals value) with press-to-click target pinning; bypasses `ManualInputs` paused staging                                                                                                                                                                                                     | `variable`, `period-ms` (`periodMs`), `value` (`string \| number \| boolean \| null`), `label`, `quiet`, `client` (prop)                                                                                                                                                        | `vsil-write-queued`, `vsil-write-result` |
| `<vsil-scenario-select>` | Scenario selector for the next run (bound to `LaunchDraft`)                                                                                                                                                                                                                                                                                                                       | `file`, `draft` (prop), `client` (prop)                                                                                                                                                                                                                                         | —                                        |
| `<vsil-variant-select>`  | Variant selector for the configuration file (`data-variants`: `none` or `available`, bound to `LaunchDraft`)                                                                                                                                                                                                                                                                      | `file`, `draft` (prop), `client` (prop)                                                                                                                                                                                                                                         | —                                        |
| `<vsil-case-select>`     | Case selector for the next run's scenario when it defines multiple cases (disables cases restricted by the active `variant` via `only`, bound to `LaunchDraft`)                                                                                                                                                                                                                   | `file`, `draft` (prop), `client` (prop)                                                                                                                                                                                                                                         | —                                        |
| `<vsil-scenario-result>` | Scenario status, case, resolved parameters, and step table (including failed step `file:line` and template `call_stack`)                                                                                                                                                                                                                                                          | `client` (prop)                                                                                                                                                                                                                                                                 | —                                        |
| `<vsil-timeline>`        | Fetches the run's recorded timeline JSON via `client.timeline()` and sets `data` on the inner `<vehicle-sil-timeline>` (scenario runs and manual runs with `record`/`record_*`)                                                                                                                                                                                                   | `client` (prop)                                                                                                                                                                                                                                                                 | —                                        |
| `<vsil-connect>`         | External bus selector. Ethernet with `network-kind="ethernet"` has separate **Physical NIC** and **Virtual NIC** selections.                                                                                                                                                                                                                                                      | `network`, `network-kind`, `file`, `draft`, `client`                                                                                                                                                                                                                            | —                                        |
| `<vsil-outside>`         | Live rows of externally connected networks, condition, and frame counts                                                                                                                                                                                                                                                                                                           | `client` (prop)                                                                                                                                                                                                                                                                 | —                                        |
| `<vsil-bus-gates>`       | Per-ECU/per-bus directional gate controls (`Connected`, `Cut RX (TX safe)`, `Cut TX (RX-only)`, `Disconnect`) backed by `ecu.connected` and `ecu.bus.<net>.{connected,tx,rx}`; switches modes in one atomic `POST /api/write` batch, warns when `ecu.connected = false` overrides all buses, and keeps `TX` active on `rx-cut` to protect sender `TxConfirmation` mailboxes       | `peer`, `network`, `period-ms` (`periodMs`), `client` (prop)                                                                                                                                                                                                                    | `vsil-write-queued`, `vsil-write-result` |
| `<vsil-peer-controls>`   | Per-ECU mid-run Start/Stop toggle with press-time peer identity pinning, single-slot in-flight suppression, and restart input mode selection (`reset` / `keep` / `explicit`)                                                                                                                                                                                                      | `peer`, `label-start` (`labelStart`), `label-stop` (`labelStop`), `quiet`, `client` (prop)                                                                                                                                                                                      | `vsil-peer-result`                       |

```html
<script type="module" src="/vsil/vehicle-sil-gui-elements.mjs"></script>
<vsil-session>
  <vsil-status></vsil-status> <vsil-run-controls></vsil-run-controls>
  <label>Throttle <vsil-slider variable="Engine.engine.throttle"></vsil-slider></label>
  <vsil-write
    variable="Engine.ecu.connected"
    value="false"
    label="Cut engine from the bus"
  ></vsil-write>
  <p>
    Engine lost:
    <vsil-value variable="Dashboard.dashboard.engine_lost" on="LOST" off="ok"></vsil-value>
  </p>
  <vsil-time-controls speeds="0.5 1 5 max"></vsil-time-controls>
  <label>Variant <vsil-variant-select></vsil-variant-select></label>
  <label>Scenario of the next run <vsil-scenario-select></vsil-scenario-select></label>
  <label>Case <vsil-case-select></vsil-case-select></label>
  <vsil-scenario-result></vsil-scenario-result>
  <script src="/timeline/vehicle-sil-timeline.js"></script>
  <vsil-timeline>
    <vehicle-sil-timeline compact hide="help tables"></vehicle-sil-timeline>
  </vsil-timeline>
</vsil-session>
```

`<vsil-timeline>` fetches the timeline JSON through the authenticated client (`client.timeline()`, falling back to `src` only on custom `Front` implementations without `timeline()`) and sets `data` and `hidden` on the `<vehicle-sil-timeline>` inside it (adding a default element if you omit one). When `timeline_url` becomes `null` (or the element disconnects), it aborts any in-flight fetch, sets `data = null` and removes `src` to release memory, hides the child, and sets `data-timeline="none"`. When a timeline is present, it sets `data-timeline="shown"` if `<vehicle-sil-timeline>` is defined; otherwise it sets `data-timeline="missing-element"`, logs a one-time `console.warn`, and flips to `shown` automatically once `<vehicle-sil-timeline>` is defined. Load the timeline script separately (`<script src="/timeline/vehicle-sil-timeline.js">` or `import '@vehicle-sil/gui-client/timeline'`).

```ts
import '@vehicle-sil/gui-client/elements'; // defines the parts
import { setReasonText, setUiText } from '@vehicle-sil/gui-client/elements';

setReasonText((reason) => (reason.code === 'busy' ? 'Wait a moment.' : null));
setUiText({ start: 'Run', stop: 'Halt' }); // reactively updates mounted parts; pass null to reset
const owner = document.querySelector('vsil-session')!;
owner.draft.setFile('simulation.yaml');
owner.draft.update({ variant: 'winter', scenario: 'scenarios/nominal.yaml' });
const controls = document.querySelector('vsil-run-controls'); // typed via HTMLElementTagNameMap
if (controls) {
  controls.intent = { speed: 'max' };
  controls.labelStart = 'Run';
}
```

### What the parts promise

Inject the original `draft` or `speedPreference` for the active `Front`. A shallow spread with all original members resolves to the original handle on assignment. The method table is frozen. Edit state via methods. Parts reject a foreign or unverifiable handle with `client-mismatch`. Reassign the matching handle to resume. The caller disposes injected handles.

- Keep launch and time controls in one `<vsil-session>`. Scripts should use its `front`. Standalone displays and writes may use the shared `connect()` connection.
- **Per-element polling period (`period-ms` / `periodMs`) and `file` override**: all 7 variable parts (`<vsil-value>`, `<vsil-meter>`, `<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, `<vsil-write>`), `<vsil-momentary>`, and `<vsil-bus-gates>` accept `period-ms` / `periodMs` (`20..60_000` ms) to request a faster polling cadence while mounted. `<vsil-bus-gates>` also accepts optional `peer` and `network` filters to narrow which ECU/network rows appear. `<vsil-run-controls>`, `<vsil-scenario-select>`, `<vsil-variant-select>`, `<vsil-case-select>`, and `<vsil-connect>` accept `file` (attribute and property) to target a specific configuration file instead of the server's start-up/current file. `<vsil-slider>` and `<vsil-number>` accept `step`, `min`, and `max` attributes and properties to override the variable's declared metadata (`<vsil-number>` renders `<input type="text" inputmode="decimal" autocomplete="off">`). `<vsil-switch>` sets `data-on="true"` or `data-on="false"` on its host element whenever the boolean value is known (and removes `data-on` when `null`).
- **Light DOM and `data-*` styling hooks**: parts draw inside a `<span class="vsil">` with no shadow DOM. Style them via `[aria-disabled="true"]`, `[data-link]`, `[data-run]`, `[data-pacing]`, `[data-stale="true"]`, `[data-can-write]`, `[data-availability="inactive"]`, `[data-on]` (`<vsil-switch>` `'true'`/`'false'`), `[data-pressed]` (`<vsil-momentary>` `'true'`/`'false'`), `[data-error]`, `[data-variants]` (`<vsil-variant-select>`: `none` or `available`), `[data-cases]` (`<vsil-case-select>`: `none` or `available`), `[data-timeline]` (`<vsil-timeline>`: `none`, `shown`, or `missing-element`), `[data-status]` and `[data-case]` (`<vsil-scenario-result>`, plus `data-status` on its steps), `[data-reason]`, `[data-caution]`, and `[data-write-status]`. On `<vsil-bus-gates>`, the host carries `data-empty`, `data-can-write`, and `data-write-status`, while each `li.vsil-bus-row` carries `data-peer`, `data-network`, `data-mode`, `data-effective-tx`, `data-effective-rx`, `data-ecu-disconnected`, `data-can-write`, `data-reason`, and `data-write-status`.
- **Write lifecycle events (`vsil-write-queued` & `vsil-write-result`) and 6-phase `data-write-status`**: `<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, `<vsil-write>`, and `<vsil-bus-gates>` expose `data-write-status` (`idle | sending | queued | applied | not-applied | unknown`, synchronized across all elements bound to the same variable key and reset automatically across run boundaries) and dispatch two bubbling, composed (`bubbles: true, composed: true`) lowercase custom events solely from the initiating element (never fired after disconnect or rebind):
  - At a confirmed pause, the 4 `ManualInputs`-backed input parts (`<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`) stage local edits with `data-unsent` and show the measured value separately; `<vsil-time-controls>` Step and Resume submit that screen batch (emitting neither per-element event because no single input initiated the batch). By contrast, `<vsil-write>` and `<vsil-bus-gates>` send `enqueue` / `enqueueVariables` immediately even while paused (`data-write-status="queued"`, emitting `vsil-write-queued` on queue arrival and `vsil-write-result` when virtual time advances).
  - `vsil-write-queued`: `CustomEvent<WriteQueuedInfo>` (`{ run_id, seq, peer, name, value }`) when the write reaches the ECU queue (`<vsil-bus-gates>` sets `name: "ecu.bus.<network>"` and `value` to the target `BusGateTargetMode`).
  - `vsil-write-result`: `CustomEvent<WriteOutcome>` — either `WriteSuccess` (`{ ok: true, run_id, seq, peer, name, value, applied_at_ms, late }`) or `WriteFailure` (`{ ok: false, phase: 'not-applied' | 'unknown', peer, name, value, error: ActionError, seq? }`).
  - Note: `<vsil-momentary>` wraps `createMomentary` / `bindMomentary` directly and does **not** dispatch `vsil-write-queued` or `vsil-write-result`; observe its state via `data-pressed`, `data-can-write`, `data-reason`, `data-release-unconfirmed`, and `data-write-status` (`idle | sending | queued | applied | not-applied | unknown`).
- **Accessible, uncluttered reason display (`.vsil-why`, `.vsil-note`, `QUIET`)**: disabled buttons stay focusable with `aria-disabled="true"`, `data-reason`, and an `aria-describedby` link to `<small class="vsil-why">` (or `<small class="vsil-note">` on variable parts). Empty descriptions and self-evident default `QUIET` codes (`not-running`, `offline`, `connecting`, `already-running`, `paused`, `not-paused`, `not-stopping`, `already-stopping`, `starting`, plus `already` on `<vsil-write>`) set `hidden` so they stay readable to screen readers without cluttering layout. When styling `.vsil-why` or `.vsil-note` in CSS, target `:not([hidden])` so your `display` rule does not unhide hidden notes. See "[Styling parts and subscribing to write events](../../docs/gui-custom-screen.md#styling-parts-and-subscribing-to-write-events)" in `docs/gui-custom-screen.md`.
- **Failure deduplication**: if the shared connection fails (e.g., missing token), each part using that shared connection gets `data-error` while the error sentence appears once (`<vsil-status>` first, otherwise the first part in document order).

### Words and the next run

`setReasonText(fn)` and `setUiText(dictOrFn | null)` (both exported from `@vehicle-sil/gui-client/elements`, alongside `DEFAULT_UI_TEXT`) customize built-in element text: `setReasonText(fn)` replaces English reason sentences (`fn(reason)` returns a string, or `null`/`undefined` to keep English; `setReasonText(null)` resets), and `setUiText(dictOrFn | null)` overrides built-in static UI labels (`start`, `stop`, `pause`, `resume`, `step`, `run-until`, `ready`, `apply`, `writing`, `bridge-role`, etc.) and reactively re-renders already-mounted `<vsil-*>` elements regardless of ESM import/mount order (`setUiText(null)` restores English defaults). On `<vsil-value>`, `<vsil-meter>`, `<vsil-number>`, `<vsil-slider>`, `<vsil-switch>`, `<vsil-select>`, `<vsil-write>`, and `<vsil-momentary>`, set `quiet="<code1>,<code2>"` (comma- and/or whitespace-separated) or `quiet="all"` / `quiet="*"` to visually hide additional non-validation notes while keeping the `aria-describedby` text in the DOM for screen readers. When `quiet` is omitted, the default `QUIET` set remains unchanged (`not-running`, `offline`, `connecting`, `already-running`, `paused`, `not-paused`, `not-stopping`, `already-stopping`, `starting` on write-blocking reasons and control buttons, plus `already` on `<vsil-write>`):

| Category                                    | Accepted `quiet` codes                                                                                                                                                                                 | Default `QUIET` (hidden when `quiet` omitted)                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Default control / write-block states        | `not-running`, `offline`, `connecting`, `already-running`, `paused`, `not-paused`, `not-stopping`, `already-stopping`, `starting`                                                                      | Yes (`data-reason` on write parts & control buttons; `<vsil-write>` also hides `already`) |
| Additional write-block reasons (`why.code`) | `read-only`, `disconnected`, `not-ready`, `ended`, `missing`, `peer-disconnected`, `parameter`, `no-range`, `no-value` (plus launcher `allowed.write` codes such as `scenario-running`, `unsupported`) | No (shown unless listed in `quiet` or `all` / `*`)                                        |
| `<vsil-value>` condition notes              | `paused`, `waiting`, `missing`, `ended`, `unavailable`, `stale-connection`, `stale-reconnecting`, `stale-peer`, `stale-reading`                                                                        | No (shown unless listed in `quiet` or `all` / `*`)                                        |
| Element schema reasons                      | `no-range` (`<vsil-slider>`), `no-enum` (`<vsil-select>`)                                                                                                                                              | No                                                                                        |
| Write failure codes (`problem.code`)        | Any `v.problem.code` (client-side `<vsil-number>` input validation errors are never suppressed)                                                                                                        | No                                                                                        |
| Wildcards                                   | `all` (case-insensitive) or `*`                                                                                                                                                                        | Suppresses all non-validation notes visually                                              |

Within `<vsil-session>` (or with an explicit `.draft` / `.speedPreference` prop), launch configuration state is owned by `LaunchDraft` (`session.draft`) and playback speed is owned separately by `SpeedPreference` (`session.speedPreference`). Switching files via `<vsil-config-select>` or `session.draft.setFile(...)` atomically invalidates all `FILE_SCOPED_FIELDS` (`variant`, `scenario`, `case`, `params`, `after_scenario`, `disable`, `enable`, `manual`, `record`, `connect`, `parameters`) before notifying subscribers—regardless of DOM mount order or detached/unmounted selectors—and `<vsil-run-controls>` refuses Start with 0 `POST /api/run` whenever file or scenario confirmation is incomplete. Toggling `free-run` preserves the selected scenario in `LaunchDraft` while stripping `SCENARIO_SCOPED_FIELDS` from the canonical start request. Group launch and time controls under one session. If setting client directly, also supply its draft or speedPreference.

For SPA navigation, keep the session mounted above the changing view. Separate sessions keep separate edits even on the same Front or file. A fixed-file part never joins a selector just because the file names match. Across DOM trees, set `run.client = owner.front` and `run.draft = owner.draft`. For time controls, set `time.client = owner.front` and `time.speedPreference = owner.speedPreference`. File changes retain `record_after_fail_ms`. It is omitted while the scenario is inactive.

Use `draft.previewStart(intent)` to inspect the effective request and refusal for a button override. `draft.start({ override: intent })` evaluates the same rules again at dispatch. Both preserve the draft and preferred speed. A pending start on the same draft blocks other buttons with `busy`. Omitted keys inherit their draft values. JavaScript callers can clear a key by explicitly passing `undefined` (for `start_paused`, explicit `undefined` resets to the default `false`, while `draft.update` and `draft.resetRun` keep the current value when `undefined`). Non-boolean `start_paused` values (such as `"false"`, `"true"`, `null`, numbers, arrays, or objects) are rejected with `invalid-argument` / `refused` before any check, stop, or start (including on `resetRun`). On `LaunchDraft`, `stageParameters(...)` keeps edit-time all-or-nothing rejection against known non-parameters (leaving draft state unchanged on failure); if ECU definitions change externally and `stageParameters` rejects an edit due to an older check result, await `draft.check({ fresh: true })` and then re-edit (calling `front.check()` alone does not update the draft's own check result).

Assigning `controls.intent` takes a snapshot, including lists and dictionaries. Reading it returns a copy. To change an override, reassign it (for example, `controls.intent = { ...controls.intent, start_paused: false }`). Set `controls.intent = null` to return to the draft values. On `<vsil-run-controls>`, the `startPaused` JavaScript property accepts only a boolean or `undefined` (non-boolean values are rejected with `invalid-argument` / `refused` without implicit boolean coercion, and Reset does not coerce invalid values to `false` first); HTML attribute presence and `"false"` rules remain unchanged. On `<vsil-time-controls>`, `run_until` reads `controls.run_until` and keeps its own `aria-describedby` reason text whenever the message differs from `step` (sharing only identical code and message pairs such as `outside-real-time`).

While idle, use `owner.speedPreference.setPreferred(2)` for the next run. During a run, request a change with `await owner.speedPreference.set(2)`. Only a confirmed target carries over. An external time lock restricts pause and step. The launch draft sends the preferred speed while the lock is active. Actual speed never sets the target.

### Connecting a network outside with the parts

`<vsil-connect network="ETH_EXT">` fetches `connections()` lazily when opened (never on page load or Tab focus), updates `LaunchDraft` (`setConnect()`), schedules canonical `check()`, and reverts unlisted targets to `none` with `data-reverted`. Set `time_policy` from script via `session.draft.update({ time_policy: 'free' })`. `<vsil-outside>` renders `client.outside` rows (both external `--connect` bridges and `role: bridge` participants from `check.raw.time_lock.because`) with `data-network`, `data-condition`, `data-role`, and `data-nothing-received`.

## Framework setup

All environments below are compiled and smoke-tested against the real packed `.tgz` in CI (`npm --prefix gui/web run verify:consumers`).

### Vanilla JS / TypeScript

```ts
import '@vehicle-sil/gui-client/elements';
import type {
  VsilSliderElement,
  VsilWriteElement,
  WriteOutcome,
  WriteQueuedInfo,
} from '@vehicle-sil/gui-client/elements';

const slider: VsilSliderElement | null = document.querySelector('vsil-slider');
slider?.addEventListener('vsil-write-queued', (e) => {
  const info: WriteQueuedInfo = e.detail;
  console.log(`queued seq=${info.seq} value=${info.value}`);
});
slider?.addEventListener('vsil-write-result', (e) => {
  const outcome: WriteOutcome = e.detail;
  if (outcome.ok) console.log(`applied at ${outcome.applied_at_ms} ms`);
  else console.error(`failed (${outcome.error.code}): ${outcome.error.message}`);
});

const cut: VsilWriteElement = document.createElement('vsil-write');
cut.variable = 'Engine.ecu.connected';
cut.value = false;
cut.label = 'Cut engine';
document.body.append(cut);
```

### Angular

Add `CUSTOM_ELEMENTS_SCHEMA` to the component and import `@vehicle-sil/gui-client/elements` (and `@vehicle-sil/gui-client/timeline` if using `<vehicle-sil-timeline>`):

```ts
import { CUSTOM_ELEMENTS_SCHEMA, Component } from '@angular/core';
import type { Front, Intent } from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/elements';
import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';

@Component({
  selector: 'app-bench',
  standalone: true,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <vsil-session [client]="front">
      <vsil-status></vsil-status>
      <vsil-run-controls [intent]="intent" label-start="Run"></vsil-run-controls>
      <vsil-slider
        variable="Engine.engine.throttle"
        (vsil-write-queued)="onQueued($event)"
        (vsil-write-result)="onResult($event)"
      ></vsil-slider>
      <vsil-write variable="Engine.ecu.connected" [value]="false" label="Cut"></vsil-write>
    </vsil-session>
  `,
})
export class BenchComponent {
  front: Front | null = null;
  intent: Intent = { speed: 'max' };
  onQueued(event: Event): void {
    const detail = (event as CustomEvent<WriteQueuedInfo>).detail;
    console.log(detail.seq, detail.value);
  }
  onResult(event: Event): void {
    const detail = (event as CustomEvent<WriteOutcome>).detail;
    console.log(detail.ok ? detail.applied_at_ms : detail.error.code);
  }
}
```

**Screen-scoped `ManualInputs` service (public API only)**

When one custom Angular screen has multiple input controls (such as a throttle field and a 100% preset button) plus Step and Resume buttons, provide one screen-scoped `@Injectable()` service on that screen component so every control shares the same `ManualInputs`. It closes its own `ManualInputs` in `DestroyRef.onDestroy()` and **never calls `front.close()`** on the borrowed `Front`.

```ts
import { Component, DestroyRef, Injectable, InjectionToken, inject, signal } from '@angular/core';
import { watch } from '@vehicle-sil/gui-client';
import type {
  Front,
  ManualInputs,
  RunInputPin,
  StepWindow,
  VariableValue,
  WriteValue,
} from '@vehicle-sil/gui-client';

export const VSIL_FRONT = new InjectionToken<Front>('VSIL_FRONT');

@Injectable()
export class ManualInputScreen {
  private readonly front = inject(VSIL_FRONT);
  private readonly inputs: ManualInputs = this.front.createManualInputs();
  private readonly throttle = 'Engine.engine.throttle';

  readonly measured = signal<VariableValue | null>(null);
  readonly unsent = signal<WriteValue | null>(null);
  readonly busy = signal(false);

  constructor() {
    const stop = watch(
      [this.front.variable(this.throttle), this.inputs.changes],
      (view, _change) => {
        this.measured.set(view.value);
        this.unsent.set(this.inputs.pending(this.throttle));
        this.busy.set(this.inputs.busy);
      },
    );
    inject(DestroyRef).onDestroy(() => {
      stop();
      // Close this screen's ManualInputs only; never close the borrowed Front.
      this.inputs.close();
    });
  }

  beginEdit(): (value: number) => boolean {
    const pin: RunInputPin = this.inputs.capture();
    return (value) => this.inputs.write(this.throttle, value, pin);
  }

  applyPreset(value: number): boolean {
    return this.inputs.write(this.throttle, value);
  }

  beginStep(ms: number): () => Promise<StepWindow> {
    const pin: RunInputPin = this.inputs.capture();
    return () => this.inputs.step(ms, pin);
  }

  beginResume(): () => Promise<void> {
    const pin: RunInputPin = this.inputs.capture();
    return () => this.inputs.resume(pin);
  }
}

@Component({
  selector: 'app-throttle-screen',
  standalone: true,
  providers: [ManualInputScreen],
  template: `
    <p>Measured: {{ screen.measured() ?? '—' }} / Unsent: {{ screen.unsent() ?? '—' }}</p>
    <button type="button" [disabled]="screen.busy()" (click)="screen.applyPreset(100)">100%</button>
    <button type="button" [disabled]="screen.busy()" (click)="step()">Step 10 ms</button>
    <button type="button" [disabled]="screen.busy()" (click)="resume()">Resume</button>
  `,
})
export class ThrottleScreenComponent {
  protected readonly screen = inject(ManualInputScreen);

  protected step(): void {
    const run = this.screen.beginStep(10);
    void run().catch(() => undefined);
  }

  protected resume(): void {
    const run = this.screen.beginResume();
    void run().catch(() => undefined);
  }
}
```

### React 18 and 19

Import `@vehicle-sil/gui-client/react` once (for example in `src/main.tsx` or `src/env.d.ts`) to register JSX types for all `vsil-*` parts and `<vehicle-sil-timeline>`.

```tsx
import { useEffect, useRef } from 'react';
import type { Front } from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/react';
import '@vehicle-sil/gui-client/timeline';
import type { VsilSliderElement, WriteOutcome } from '@vehicle-sil/gui-client/elements';

// React 19: lowercase `on<event>` JSX props delegate directly via addEventListener.
export function BenchReact19({ front }: { front: Front }) {
  return (
    <div>
      <vsil-session client={front}>
        <vsil-status />
        <vsil-run-controls intent={{ speed: 'max' }} labelStart="Run" />
        <vsil-value variable="Engine.engine.speed" noUnit={false} />
        <vsil-slider
          variable="Engine.engine.throttle"
          onvsil-write-queued={(e) => console.log(e.detail.seq)}
          onvsil-write-result={(e) =>
            console.log(e.detail.ok ? e.detail.applied_at_ms : e.detail.error.code)
          }
        />
        <vsil-write variable="Engine.ecu.connected" value={false} label="Cut" />
      </vsil-session>
      <vehicle-sil-timeline
        compact={true}
        variables={['Engine.*']}
        onload={(e) => console.log(e.detail.status)}
        onerror={(e) => console.error(e.detail.message)}
      />
    </div>
  );
}

// React 18 (also works in React 19): attach custom element listeners and object props via ref + useEffect.
export function BenchSliderReact18({ front }: { front: Front }) {
  const ref = useRef<VsilSliderElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.client = front;
    const onResult = (e: CustomEvent<WriteOutcome>) => console.log(e.detail);
    el.addEventListener('vsil-write-result', onResult);
    return () => el.removeEventListener('vsil-write-result', onResult);
  }, [front]);
  return <vsil-slider ref={ref} variable="Engine.engine.throttle" />;
}
```

> **React 19 `onload` / `onerror` note**: React intercepts PascalCase `onLoad` / `onError` as synthetic React events that never fire for custom-element `CustomEvent`s (our `./react` types omit `onLoad` / `onError` on `<vehicle-sil-timeline>` to catch this at compile time). Use lowercase `onload` / `onerror` in React 19, or `ref` + `addEventListener` when supporting both React 18 and React 19.

**React 19 recipe: `createFront()` + `front.variables()` alias map + `<vehicle-sil-timeline>`**

```tsx
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  createFront,
  type Front,
  type FrontStatus,
  type VariableGroupSnapshot,
} from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/react';
import { readTimeline, type TimelineDocument } from '@vehicle-sil/gui-client/timeline';

const SIGNALS = {
  speed: 'Engine.engine.speed',
  throttle: 'Engine.engine.throttle',
} as const;

const LABELS: Record<string, string> = {
  [SIGNALS.speed]: 'Engine speed',
  [SIGNALS.throttle]: 'Throttle',
};

function describeSampleState(
  status: FrontStatus,
  snap: VariableGroupSnapshot<typeof SIGNALS> | null,
  isNextRun: boolean,
): string {
  const speedView = snap?.views.speed;
  const condition = speedView?.condition;
  const kind = condition?.kind;
  if (status.run === 'starting' || status.run === 'waiting') {
    return isNextRun ? 'next run starting (waiting for first sample)' : 'waiting for first sample';
  }
  if (status.run === 'ended' || status.run === 'crashed' || kind === 'ended') {
    if (!speedView?.text) {
      return status.run === 'crashed' ? 'crashed (no sample)' : 'ended (no sample)';
    }
    return status.run === 'crashed' ? 'last value before crash' : 'final value of ended run';
  }
  if (kind === 'waiting') {
    return isNextRun ? 'next run: waiting for first sample' : 'waiting for first sample';
  }
  if (condition?.kind === 'stale') return `stale (${condition.why})`;
  if (kind === 'paused' || (Boolean(snap?.paused) && Boolean(speedView?.text))) return 'paused';
  if (kind === 'live') return isNextRun ? 'live (next run)' : 'live';
  return status.run === 'none' ? 'no run' : status.run;
}

// In a browser page served by vehicle-sil-gui, createFront() auto-fills baseUrl and takeToken(window).
export function LiveAndTimelineBench() {
  const [front] = useState<Front>(() => createFront({ watchPeriodMs: 20 }));
  const status = useSyncExternalStore(front.status.subscribe, front.status.get);
  const timelineUrl = useSyncExternalStore(front.timeline_url.subscribe, front.timeline_url.get);
  const [snap, setSnap] = useState<VariableGroupSnapshot<typeof SIGNALS> | null>(null);
  const [timelineDoc, setTimelineDoc] = useState<TimelineDocument | null>(null);
  const [runHistory, setRunHistory] = useState<string[]>([]);

  useEffect(() => {
    const stopWatch = front
      .variables(SIGNALS, { periodMs: 20 })
      .subscribe(setSnap, { immediate: true });
    return () => {
      stopWatch();
      front.close();
    };
  }, [front]);

  useEffect(() => {
    const id = status.run_id;
    if (!id) return;
    setRunHistory((prev) => (prev.at(-1) === id ? prev : [...prev, id]));
  }, [status.run_id]);

  useEffect(() => {
    if (!timelineUrl) {
      setTimelineDoc(null);
      return;
    }
    const ac = new AbortController();
    void front
      .timeline({ url: timelineUrl, signal: ac.signal })
      .then((raw) => {
        const parsed = readTimeline(raw);
        setTimelineDoc(parsed.timeline ?? null);
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, [front, timelineUrl]);

  const isNextRun =
    runHistory.length > 1 ||
    (runHistory.length >= 1 &&
      (status.run_id === null ? status.run === 'starting' : status.run_id !== runHistory[0]));
  const speedView = snap?.views.speed;
  const waitingForSample =
    status.run === 'starting' ||
    status.run === 'waiting' ||
    speedView?.condition.kind === 'waiting';
  const speedText =
    !waitingForSample && speedView?.text
      ? `${speedView.text}${speedView.unit ? ` ${speedView.unit}` : ''}`
      : '—';
  const sampleState = describeSampleState(status, snap, isNextRun);
  const throttleStatus = snap?.views.throttle.write_status;
  const queuedThrottle = throttleStatus?.kind === 'queued' ? throttleStatus.value : null;

  return (
    <section>
      <p>
        {/* Display the full opaque status.run_id; never truncate to a prefix. */}
        Run <code>{status.run_id ?? '—'}</code> ({sampleState}) · Speed: {speedText}
        {queuedThrottle !== null ? ` · Queued throttle: ${String(queuedThrottle)}` : ''}
      </p>
      {!waitingForSample && speedView?.note && <p>{speedView.note}</p>}
      <button
        type="button"
        disabled={!snap?.views.throttle.can_write}
        onClick={() => void front.enqueueVariables({ [SIGNALS.throttle]: 50 })}
      >
        Queue 50% throttle
      </button>
      {timelineDoc !== null && (
        <vehicle-sil-timeline
          data={timelineDoc}
          compact={true}
          variables={Object.values(SIGNALS)}
          labels={LABELS}
          onload={(e) => console.log('loaded status:', e.detail.status)}
        />
      )}
    </section>
  );
}
```

**React 18 and 19 recipe: binding `PeerControlView.bindButton()` and `BusGatesController.bindButton()` safely**

> **Do not use inline per-render callback refs (`ref={bindPeerRef(peer)}` or `ref={(el) => ...}` returning a new function each render).** When a callback ref changes identity on a re-render (for example during a 50 ms bus or telemetry update), React calls `oldRef(null)` -> `unbind()` and `newRef(btn)` -> `bindButton()`. If that occurs between `pointerdown` and `click`, the active press state is cleared and the click is dropped. Bind inside a dedicated button component with `useEffect` (depending only on `[view, peer]` or `[controller, peer, network, mode]`), or cache one stable ref callback per key across renders.

```tsx
import { useEffect, useRef, useState } from 'react';
import type { Front } from '@vehicle-sil/gui-client';
import {
  BUS_GATE_MODES,
  createBusGates,
  createPeerControlView,
  type BusGateTargetMode,
  type BusGatesController,
  type BusGatesSnapshot,
  type PeerControlSnapshot,
  type PeerControlView,
} from '@vehicle-sil/gui-client/ui';

function PeerToggleButton({
  view,
  peer,
  disabled,
  label,
}: {
  view: PeerControlView | null;
  peer: string;
  disabled: boolean;
  label: string;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const btn = buttonRef.current;
    if (!btn || !view) return;
    return view.bindButton(btn, { peer });
  }, [view, peer]);
  return (
    <button ref={buttonRef} type="button" disabled={disabled}>
      {label}
    </button>
  );
}

function BusGateModeButton({
  controller,
  peer,
  network,
  mode,
  pressed,
  disabled,
}: {
  controller: BusGatesController | null;
  peer: string;
  network: string;
  mode: BusGateTargetMode;
  pressed: boolean;
  disabled: boolean;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const btn = buttonRef.current;
    if (!btn || !controller) return;
    return controller.bindButton(btn, { peer, network, mode });
  }, [controller, peer, network, mode]);
  return (
    <button ref={buttonRef} type="button" aria-pressed={pressed} aria-disabled={disabled}>
      {mode}
    </button>
  );
}

export function PeerAndBusControlPanel({ front }: { front: Front }) {
  const [peerView, setPeerView] = useState<PeerControlView | null>(null);
  const [busGates, setBusGates] = useState<BusGatesController | null>(null);
  const [peerSnap, setPeerSnap] = useState<PeerControlSnapshot | null>(null);
  const [busSnap, setBusSnap] = useState<BusGatesSnapshot | null>(null);

  useEffect(() => {
    const view = createPeerControlView(front);
    const gates = createBusGates(front);
    setPeerView(view);
    setBusGates(gates);
    setPeerSnap(view.state.get());
    setBusSnap(gates.state.get());
    const stopPeers = view.state.subscribe(setPeerSnap);
    const stopBuses = gates.state.subscribe(setBusSnap);
    return () => {
      stopPeers();
      stopBuses();
      gates.close();
      view.close();
      setPeerView(null);
      setBusGates(null);
    };
  }, [front]);

  return (
    <section>
      <ul>
        {(peerSnap?.peers ?? []).map((row) => (
          <li key={row.name}>
            <PeerToggleButton
              view={peerView}
              peer={row.name}
              disabled={!row.canAct}
              label={row.connected ? `Stop ${row.name}` : `Start ${row.name}`}
            />
            <span>{row.state}</span>
            {row.op.problem && (
              <span>
                {row.op.problem.outcome}: {row.op.problem.code}
              </span>
            )}
          </li>
        ))}
      </ul>
      <ul>
        {(busSnap?.rows ?? []).map((row) => (
          <li key={row.key}>
            <span>
              {row.gate.peer} {row.gate.network}: {row.state.mode}
            </span>
            {BUS_GATE_MODES.map((mode) => (
              <BusGateModeButton
                key={mode}
                controller={busGates}
                peer={row.gate.peer}
                network={row.gate.network}
                mode={mode}
                pressed={row.pressedMode === mode}
                disabled={row.disabled}
              />
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}
```

### Vue 3

Configure Vue's template compiler so `vsil-*` and `vehicle-sil-timeline` are treated as native custom elements (for example in `vite.config.ts`: `vue({ template: { compilerOptions: { isCustomElement: (tag) => tag.startsWith('vsil-') || tag === 'vehicle-sil-timeline' } } })`), and import `@vehicle-sil/gui-client/vue` for `vue-tsc` types:

```vue
<script setup lang="ts">
import type { Front, Intent } from '@vehicle-sil/gui-client';
import '@vehicle-sil/gui-client/elements';
import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/vue';

const props = defineProps<{ front: Front | null }>();
const intent: Intent = { speed: 'max' };

function onWriteQueued(event: CustomEvent<WriteQueuedInfo>) {
  console.log(event.detail.seq, event.detail.value);
}
function onWriteResult(event: CustomEvent<WriteOutcome>) {
  console.log(event.detail.ok ? event.detail.applied_at_ms : event.detail.error.code);
}
</script>

<template>
  <vsil-session :client="props.front">
    <vsil-status />
    <vsil-run-controls :intent="intent" label-start="Run" />
    <vsil-value variable="Engine.engine.speed" :noUnit="true" />
    <vsil-slider
      variable="Engine.engine.throttle"
      @vsil-write-queued="onWriteQueued"
      @vsil-write-result="onWriteResult"
    />
    <vsil-write
      variable="Engine.ecu.connected"
      :value="false"
      label="Cut"
      @vsil-write-queued="onWriteQueued"
      @vsil-write-result="onWriteResult"
    />
  </vsil-session>
</template>
```

### Svelte 5

Import `@vehicle-sil/gui-client/svelte` for `svelte-check` element and event typing:

```svelte
<script lang="ts">
  import type { Front, Intent } from '@vehicle-sil/gui-client';
  import '@vehicle-sil/gui-client/elements';
  import type { WriteOutcome, WriteQueuedInfo } from '@vehicle-sil/gui-client/elements';
  import '@vehicle-sil/gui-client/svelte';

  let { front }: { front: Front | null } = $props();
  const intent: Intent = { speed: 'max' };

  function onWriteQueued(event: CustomEvent<WriteQueuedInfo>) {
    console.log(event.detail.seq, event.detail.value);
  }
  function onWriteResult(event: CustomEvent<WriteOutcome>) {
    console.log(event.detail.ok ? event.detail.applied_at_ms : event.detail.error.code);
  }
</script>

<vsil-session client={front}>
  <vsil-status></vsil-status>
  <vsil-run-controls {intent} label-start="Run"></vsil-run-controls>
  <vsil-time-controls speeds="0.5 1 max" stepMs={25}></vsil-time-controls>
  <vsil-value variable="Engine.engine.speed" noUnit={true}></vsil-value>
  <vsil-slider
    variable="Engine.engine.throttle"
    onvsil-write-queued={onWriteQueued}
    onvsil-write-result={onWriteResult}
  ></vsil-slider>
  <vsil-write
    variable="Engine.ecu.connected"
    value={false}
    label="Cut"
    onvsil-write-queued={onWriteQueued}
    onvsil-write-result={onWriteResult}
  ></vsil-write>
</vsil-session>
```

## Migrating from v0.12.0

v0.13.0 narrows the root entry point, splits helpers by purpose, moves screen state ownership onto `Front`, and removes backward-compatibility shims (`front.low`, `pageIntent`, and pre-v0.13 helpers such as `ensurePaused` / `intentFor`). Use the before/after rewrites below to update existing code.

**Upgrade directly to `0.13.0` (Protocol v7, mandatory gRPC, and Step-0 `initial-control-v1`)**: `v0.12.0` users do not need any intermediate protocol version step. Align the GUI server (`vehicle-sil-gui --version`), launcher (`vehicle_sil_launch version`, requiring `control-server` and `initial-control-v1`), and client (`npm install @vehicle-sil/gui-client@0.13.0` or the matching `client/` directory including `chunks/`) to `0.13.0`. Remove `--no-variables` and `vehicle-sil-gui[variables]` (`grpcio` and `protobuf` are now required dependencies). For Step-0 initial parameters (`options.parameters` / `LaunchDraft.stageParameters`), only required controllable ECUs (`step0_eligible === true`) are accepted (others fail with `not-step0-target` before any write is sent), and receipt (`all_queued === true` with a valid `seq`) is distinct from application on the first step.

### 1. Root 5 runtime exports, 4 screen factories on `Front`, and unified paused start

The root `@vehicle-sil/gui-client` entry exports strictly 5 runtime values (`ActionError`, `connect`, `createFront`, `until`, `watch`). The 4 screen factories live on `Front`: `front.createManualInputs()`, `front.createLaunchDraft()`, `front.createSpeedPreference()`, and `front.createRunInputLifetime()`. Replace `pageIntent` / `intentFor` with `LaunchDraft` and replace `ensurePaused` with `front.run.start({ start_paused: true }, { waitUntil: 'ready' })`.

Before (v0.12.0):

```text
import { pageIntent } from '@vehicle-sil/gui-client/elements';
pageIntent.update({ variant: 'winter', start_paused: true });
const run = await front.run.ensurePaused({ timeoutMs: 30_000 });
```

After (v0.13.0):

```ts
import { connect } from '@vehicle-sil/gui-client';

const front = await connect();
const speed = front.createSpeedPreference();
const draft = front.createLaunchDraft({ preferredSpeed: speed.preferred });
const inputs = front.createManualInputs();
const lifetime = front.createRunInputLifetime();
draft.update({ variant: 'winter', start_paused: true });

const run = await front.run.start(
  { start_paused: true },
  { waitUntil: 'ready', timeoutMs: 30_000 },
);
console.log(run.run_id, run.status.get().state);
inputs.close();
draft.dispose();
speed.dispose();
void lifetime;
```

### 2. Purpose-split subpaths

Imports outside the 5 root runtime values move to dedicated subpaths across the `package.json` `exports`: `.`, `./ui`, `./can`, `./low`, `./protocol`, `./elements`, `./elements.css`, `./panel`, `./timeline`, `./vite`, `./react`, `./vue`, and `./svelte`.

Before (v0.12.0):

```text
import {
  createMomentary,
  createCanQueryController,
  createClient,
  PROTOCOL_VERSION,
  setUiText,
} from '@vehicle-sil/gui-client';
```

After (v0.13.0):

```ts
import { ActionError, connect, createFront, until, watch } from '@vehicle-sil/gui-client';
import { createMomentary } from '@vehicle-sil/gui-client/ui';
import { createCanQueryController } from '@vehicle-sil/gui-client/can';
import { createClient } from '@vehicle-sil/gui-client/low';
import { PROTOCOL_VERSION } from '@vehicle-sil/gui-client/protocol';
import { setUiText } from '@vehicle-sil/gui-client/elements';

void [
  ActionError,
  connect,
  createFront,
  until,
  watch,
  createMomentary,
  createCanQueryController,
  createClient,
  PROTOCOL_VERSION,
  setUiText,
];
```

### 3. `front.low` removal and transport injection in `./low`

`front.low` is removed from `Front`, and custom `http` / `socket` transport options are rejected on root `connect()` / `createFront()`. Import `getLowClient(front)` and `createFrontWithTransport(...)` from `@vehicle-sil/gui-client/low`.

Before (v0.12.0):

```text
import { createFront } from '@vehicle-sil/gui-client';

const front = createFront({ baseUrl: 'http://127.0.0.1:8765/', http, socket });
front.low.connect();
void front.low.loadApp();
```

After (v0.13.0):

```ts
import { createFrontWithTransport, getLowClient } from '@vehicle-sil/gui-client/low';
import type { HttpTransport, SocketFactory } from '@vehicle-sil/gui-client/low';

export function createInjected(http: HttpTransport, socket: SocketFactory) {
  const front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:8765/',
    autoConnect: false,
    http,
    socket,
  });
  const low = getLowClient(front);
  low.connect();
  void low.loadApp().catch(() => undefined);
  return front;
}
```

### 4. Connection ownership (1 `Front` owns 1 `GuiClient`)

In browsers, no-arg `connect()` returns the single page-shared `Front`. Passing a URL or options (`connect(url, opts)` / `createFront(...)`) creates an independent `Front` that its owner must close. Components, services, and custom panels that **borrow** a `Front` must close only their own handles (`inputs.close()`, `stop()`) and never call `front.close()`.

Before (v0.12.0):

```text
// Component borrowing a shared Front closed the whole page connection on unmount.
export function cleanup(front: Front) {
  front.close();
}
```

After (v0.13.0):

```ts
import type { Front } from '@vehicle-sil/gui-client';

export function mountBorrowed(front: Front): () => void {
  const inputs = front.createManualInputs();
  const stop = front.status.subscribe(() => undefined);
  return () => {
    stop();
    inputs.close();
    // Do NOT call front.close() when borrowing Front.
  };
}
```

### 5. Zero-build copy (`client/` including `chunks/`) and custom panels

Browser bundles share common ESM modules under `chunks/`. Never copy a single `.mjs` file alone: copy the entire `client/` folder (including `chunks/`) next to your HTML or Node.js script, or load directly from `/vsil/` when served by `vehicle-sil-gui --web`. Custom dashboard panels import `definePanel` from `/vsil/vehicle-sil-gui-panel.mjs`, not `/vsil/vehicle-sil-gui-client.mjs`.

Before (v0.12.0):

```text
// Copying only vehicle-sil-gui-client.mjs breaks shared chunk imports.
cp tools/current/client/vehicle-sil-gui-client.mjs ./public/
// Panel importing definePanel from the root client bundle:
import { definePanel } from '/vsil/vehicle-sil-gui-client.mjs';
```

After (v0.13.0):

```text
# Copy the whole client/ folder including chunks/
cp -r tools/current/client ./public/client
```

```js
// Custom panel served by vehicle-sil-gui
import { definePanel } from '/vsil/vehicle-sil-gui-panel.mjs';
```

### 6. Paused manual edits in `ManualInputs` and post-step reads with `stepAndRead()`

While paused, ordinary edits recorded through `inputs.write(ref, value, pin?)` (or `inputs.stage(ref, value, pin?)`) stay buffered in that screen's `ManualInputs` until that same screen calls `inputs.step(ms, pin?)` or `inputs.resume(pin?)`. For deterministic post-step verification, prefer `run.stepAndRead(...)` instead of assuming live watch callbacks have already rendered when `step()` resolves.

Before (v0.12.0):

```text
await front.variable('Engine.engine.throttle').write(50);
await front.time.step(20);
console.log(front.variable('Engine.engine.speed').get().value); // may still show pre-step sample
```

After (v0.13.0):

```ts
import type { RunHandle } from '@vehicle-sil/gui-client';

export async function stepThrottleAndRead(run: RunHandle) {
  const result = await run.stepAndRead({
    writes: { 'Engine.engine.throttle': 50 },
    stepMs: 20,
    read: { speed: 'Engine.engine.speed' },
  });
  if (result.readings.speed.status === 'observed') {
    console.log(result.time.to_ms, result.readings.speed.value);
  }
  return result;
}
```

### 7. Partial acceptance and `outcome === 'unknown'`

When an operation rejects with `ActionError` where `error.outcome === 'unknown'`, or when `stepAndRead()` resolves with `result.status === 'partial'` (or `all_writes_applied === false`), some target ECUs may already have queued or applied writes. Never blindly resend or auto-advance: inspect `error.operation`, `result.writes`, `front.status.get()`, or `run.readSnapshot(...)` first.

Before (v0.12.0):

```text
try {
  await front.variable('Engine.engine.throttle').write(50);
} catch {
  await front.variable('Engine.engine.throttle').write(50); // unsafe blind retry
}
```

After (v0.13.0):

```ts
import { ActionError } from '@vehicle-sil/gui-client';
import type { RunHandle } from '@vehicle-sil/gui-client';

export async function writeSafely(run: RunHandle): Promise<void> {
  try {
    const result = await run.stepAndRead({
      writes: { 'Engine.engine.throttle': 50 },
      stepMs: 20,
      read: { throttle: 'Engine.engine.throttle' },
    });
    if (result.status === 'partial' || !result.all_writes_applied) {
      console.warn(
        'Partial result; inspect per-variable state before retrying:',
        result.writes,
        result.error,
      );
    }
  } catch (error) {
    if (error instanceof ActionError && error.outcome === 'unknown') {
      console.warn(
        'Outcome unknown; inspect current snapshot/operation:',
        error.code,
        error.operation,
      );
      return;
    }
    throw error;
  }
}
```

## Low-level API and see also

| To find                                                                                                                                                                                | Document                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Low-level `createClient()`, full `Public API`, `variables.bind()`, `createWaveforms()`, `createVariableEditor()`, `raw` keys, lifecycle, and contributor tests                         | [docs/gui-client-low-level.md](../../docs/gui-client-low-level.md)                             |
| Control `reason.code` / `caution.code` tables, CSP restrictions, live polling vs `--timeline`/`Spy`, and screen rules                                                                  | [docs/gui-custom-screen.md](../../docs/gui-custom-screen.md), [docs/gui.md](../../docs/gui.md) |
| Step-by-step guide to build and serve your own screen                                                                                                                                  | [Build your own screen for the browser GUI](../../docs/howto/gui-screen.md)                    |
| Server HTTP and WebSocket protocol specification                                                                                                                                       | [gui/protocol/README.md](../protocol/README.md)                                                |
| No-build HTML/CSS/JS screen starter template (`<vsil-*>` Web Components)                                                                                                               | [examples/gui_starter](../../examples/gui_starter/)                                            |
| No-build custom HTML/CSS screen without `<vsil-*>` (`view.current_value`, `bindActionButton`, `bindNumberInput`, `bindRange`, `ManualInputs`, `enqueue`, momentary, `createWaveforms`) | [examples/gui_custom](../../examples/gui_custom/)                                              |
| Node.js headless client examples (`run.mjs`, `front.mjs`, `variables.mjs`)                                                                                                             | [examples/gui_client](../../examples/gui_client/)                                              |
