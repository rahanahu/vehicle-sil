---
name: vehicle-sil-gui
description: >-
  Build custom browser operator panels, control screens, dashboard panels, and
  Node.js GUI client tools on top of a distributed vehicle-sil package
  (tools/current/, vehicle-sil-gui, @vehicle-sil/gui-client). Use when creating
  or editing custom HTML/JS/framework screens served via vehicle-sil-gui --web,
  using <vsil-*> custom elements or connect() / Front / ManualInputs /
  stepAndRead, handling CSP rules, paused-mode edits, run lifecycle, stale or
  missing variable states, and ActionError outcomes.
---

# Vehicle-SIL Custom GUI and Client Tools

Build custom browser operator screens and GUI automation scripts on `@vehicle-sil/gui-client` and `vehicle-sil-gui` without reinventing WebSocket ordering, reconnect state machines, write mutexes, or pause polling.

## 1. Public artifacts in the distribution

Start from the files shipped inside the prebuilt tools directory (`tools/current/`):

| Artifact | Purpose |
|---|---|
| `tools/current/gui_starter/` | Zero-build starter screen (`index.html`, `main.js`, `style.css`, `README.md`, `README.ja.md`). Copy it as a starting point and run `vehicle-sil-gui --web <dir> simulation.yaml`. |
| `tools/current/client/README.md` (`README.ja.md`) | Full API reference, the `<vsil-*>` custom elements, recipes, and Angular/React/Vue/Svelte/Vite setup. |
| `tools/current/client/*.mjs`, `chunks/`, `vehicle-sil-elements.css`, `panel.d.ts`, `vehicle-sil-timeline.js` (`.d.ts`) | Built browser/Node ESM entrypoints, shared chunks, optional baseline CSS, standalone TypeScript declarations for custom panels (`definePanel`), and `<vehicle-sil-timeline>`. |
| `tools/current/client/vehicle-sil-gui-client-*.tgz` | npm package with full TypeScript types (`npm install <path>.tgz`). |
| `tools/current/protocol/openapi.yaml`, `tools/current/protocol/schemas/*.schema.json` | Offline machine-readable HTTP/WebSocket/CLI-JSON API contracts (needed only when talking to the server without `@vehicle-sil/gui-client`). |
| `tools/current/bin/vehicle-sil-gui` | GUI server launcher (`--web <dir>`, `--port <n>`, `--no-browser`, `--no-save`, `--no-auth`, `--dev-origin <origin>`, `--json`). |

Keep the GUI server (`vehicle-sil-gui --version`), launcher (`vehicle_sil_launch version --json`, checked by the server at startup for matching distribution version and required features including `control-server` and `initial-control-v1`), and client (`@vehicle-sil/gui-client@<version>` or copied `client/` including `chunks/`) on the same distribution version; the client checks `vehicle_sil_gui` protocol version (`PROTOCOL_VERSION`, currently `7`) on `GET api/app` and WebSocket `hello` and refuses mismatches without reconnecting on `hello`.

- **Source-checkout invocation**: When running `vehicle-sil-gui --root <dir> <config>` from a repository checkout, the positional `<config>` path is resolved relative to the current working directory (not relative to `--root`) and must lie inside `--root`.
- **Standard GUI features vs custom screens**: Mid-run individual ECU stop/restart (`peers/start`, `peers/stop`), unregistered diagnostics (`peers/prepare`, `peers/attach`), and direct Vector XL diagnostics (`vehicle-sil-gui --direct-xl PEER SIL DIRECT BRIDGE`) are provided by the standard GUI and GUI server HTTP API (see `docs/gui.md` and `gui/protocol/README.md`)—do not reimplement them in custom screens.

Discover exact ECU participant names, variable names, ranges, enum items, and built-in bus gates (`ecu.connected`, `ecu.bus.<net>.*`) with `vehicle_sil_launch check simulation.yaml --json` (see `vehicle-sil-scenarios`) before hardcoding variable refs.

## 2. Choose the delivery mode and CSP rules

| Mode | How to load | Important rules |
|---|---|---|
| Zero-build served by `vehicle-sil-gui --web <dir>` | `<script type="module" src="/vsil/vehicle-sil-gui-elements.mjs">` and `import { connect, watch, ActionError } from '/vsil/vehicle-sil-gui-client.mjs'` (optional `<link rel="stylesheet" href="/vsil/vehicle-sil-elements.css">`) | Nothing to copy. Always open the printed server URL including `#token=...` (unless started with `--no-auth`). Never mix `/vsil/` modules with copied `.mjs` files—two copies create two connections. If an already-open tab on the same port shows `rejected`, pasting a new `http://127.0.0.1:<port>/#token=...` URL only changes `#hash` without reloading—open it in a new tab or reload after pasting so `takeToken` runs. |
| External static HTML or Node.js 22+ outside `--web` | Reference `tools/current/client/` directly, or copy the **entire** `client/` folder including `chunks/` next to your HTML/script, then `import { connect } from './client/vehicle-sil-gui-client.mjs'` | Never import `chunks/chunk-*.mjs` directly. When upgrading, replace the entire `client/` folder from the same build. |
| npm / framework build (Angular, Vite, React, Vue, Svelte) | `npm install tools/current/client/vehicle-sil-gui-client-*.tgz` (or `@vehicle-sil/gui-client@<version>`) | Use `vehicleSilViteProxy()` from `@vehicle-sil/gui-client/vite` (forwards `/api`, `/ws` with `ws: true`, `/vsil`, `/timeline`, `/panels`, `/can-exports`; default target `http://127.0.0.1:8765`) with `--dev-origin http://127.0.0.1:<port>` during development. |

**CSP constraint**: `vehicle-sil-gui` serves screen files with `script-src 'self'`. Inline `<script>` blocks and inline event attributes (`onclick="..."`) are blocked—put all JavaScript in external module files (such as `main.js`). Inline `<style>` / `style="..."` are allowed (`style-src 'self' 'unsafe-inline'`).

**Package surface**:
- **5 root runtime exports** from `@vehicle-sil/gui-client` (DOM-free): `connect`, `createFront`, `watch`, `until`, `ActionError`.
- **Entrypoints** (`package.json` `exports`): `.`, `./ui`, `./can`, `./low`, `./protocol`, `./elements`, `./elements.css`, `./panel`, `./timeline`, `./vite`, `./react`, `./vue`, `./svelte`.

## 3. Choose the UI path: `<vsil-*>` Web Components vs custom HTML/CSS (`ManualInputs`)

Split the entry point up front so you never mix two competing `ManualInputs` scopes on one panel:

| Path | When to use | Runnable starting point |
| --- | --- | --- |
| **Standard Web Components (`<vsil-*>`)** | Ready-made `<vsil-session>`, `<vsil-status>`, `<vsil-run-controls>`, `<vsil-time-controls>`, `<vsil-value>`, `<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, `<vsil-momentary>`, `<vsil-write>`, `<vsil-scenario-*>`, `<vsil-timeline>` fit the screen. | `examples/gui_starter/` (`tools/current/gui_starter/`) |
| **Custom HTML/CSS (no `<vsil-*>`)** | You author custom HTML/CSS controls, meters, and waveforms directly on `Front`. Use `front.variable(ref).bindRange(input, { manual })` and the **same** `ManualInputs`'s `step` / `resume`. | `examples/gui_custom/` (ordinary input, explicit `enqueue`, momentary, and `createWaveforms` side by side) |

Inside `<vsil-session>`, the 4 ordinary input parts (`<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`) already share `<vsil-session>`'s internal `ManualInputs` (`data-unsent`) with `<vsil-time-controls>` **Step** / **Resume**, whereas `<vsil-write>` and `<vsil-bus-gates>` pin the run on press and queue immediately on the ECU via `enqueue` / `enqueueVariables` (`data-write-status="queued"`, applied on the next virtual-time advance). For a small script alongside `<vsil-*>` parts, reuse `const front = document.querySelector('vsil-session').front` rather than opening a second connection, and do **not** create a duplicate `front.createManualInputs()` alongside those built-in `<vsil-*>` input/time elements.

When building a **custom HTML/CSS screen without `<vsil-*>`**, create **one** `front.createManualInputs()` per control panel and route `bindRange(slider, { manual })`, numeric/preset edits, and **Step** / **Resume** on that panel through it:

```js
import { ActionError, createFront, watch } from '/vsil/vehicle-sil-gui-client.mjs';

const front = createFront(); // dedicated handle owned by this screen (close only because we own it)
const inputs = front.createManualInputs();
const lifetime = front.createRunInputLifetime();
const throttleRef = 'Engine.engine.throttle';

// Continuous slider: delegate exclusively to bindRange(slider, { manual }); never add duplicate input/change write listeners.
const unbindSlider = front.variable(throttleRef).bindRange(sliderEl, { manual: inputs, periodMs: 50 });

// Numeric form / preset: submit on <form> submit (preventDefault) instead of Enter + change so Enter never double-sends
// and re-submitting the same value still works intentionally.
const pin = inputs.capture();
inputs.write(throttleRef, 50, pin); // returns false if refused; true is local acceptance only, not ECU application

// Show unsent local paused edits separately from measured ECU readings (`view.value`, never `display_value`).
const stopDraft = watch(inputs.changes, () => {
  const pending = inputs.pending(throttleRef);
  draftLabel.textContent = pending === null ? '' : `Pending: ${pending} (target fixed at edit)`;
  stepButton.disabled = inputs.busy;
});

// Step or Resume on the SAME ManualInputs sends the latest staged value per variable once, confirms queueing,
// and clears the draft automatically on advance, disconnect, or run replacement.
async function onStep(stepMs) {
  try {
    await inputs.step(stepMs, inputs.capture());
  } catch (error) {
    handleActionError(error);
  }
}

// Allowed Stop remains operable across WS disconnect when a known target exists (`isSameRun`, not `isCurrent`).
async function onStop(stopPin) {
  if (stopPin.target && lifetime.isSameRun(stopPin)) {
    await front.run.stop({ target: stopPin.target });
  }
}
```

Key input-path distinctions and `ManualInputs` rules:
- **Ordinary input vs explicit immediate send vs momentary**:
  - *Ordinary input* (`bindRange(input, { manual })`, `inputs.write(ref, value, pin)`): while running, coalesces via `writeLatest`; while normally paused (after Step 0), buffers locally with **0 write requests** until the **same** `ManualInputs`'s `step()` / `resume()` sends the batch once (another screen's Step discards local edits without sending them). Keep normal paused edits distinct from 0 ms initial Step-0 `parameter` inputs (`holding === true` / `options.parameters`).
  - *Explicit immediate send* (`variable.enqueue(value, { target })` / `variable.write(value, { target })`): bypasses `ManualInputs` pause staging. Separate **receipt** (`enqueue()` resolving with `seq`), **application** (`queued.applied()` / `write()`), and **interrupted wait** (`ActionError` with `outcome === 'unknown'`). Direct `write()` rejects immediately while stationary paused (`ActionError('run-paused', ..., 'refused')`) unless `{ allowPausedWait: true }` is passed.
  - *Momentary press-and-hold* (`createMomentary` + `bindMomentary` from `@vehicle-sil/gui-client/ui`): serializes `on`/`off` writes, handles pointer capture/blur/hide/`pagehide` (`keepalive: true`), releases on `running -> paused` unless `{ allowWhilePaused: true }`, and surfaces `state.release_unconfirmed` instead of sending automatic compensating writes after disconnect or uncertain `on`.
- **Gate writes on `can_write`**: Even right after `paused 0 ms` appears, `front.variable(ref).get().can_write` can briefly be `false` (`why.code === 'not-ready'`) until the variable catalog settles; gate custom write controls with `watch(front.variable(ref), (v) => { writeBtn.disabled = !v.can_write; })` before calling `inputs.write(...)`.
- Use `inputs.write(ref, value, pin)` (returns `boolean`) for ordinary UI controls and presets. `inputs.stage(ref, value, pin)` (returns `'running' | 'staged' | 'refused'`) is low-level only for integrating custom immediate write paths (such as `bindRange`); it does **not** send when it returns `'running'`.
- For continuous sliders, use `front.variable(ref).bindRange(input, { manual: inputs })`; do not add an extra `write()`/`writeLatest()` inside an `onchange` handler on top of `oninput` or `bindRange()` (avoid double-sending). Note that `writeLatest()` returns `void` and silently ignores calls while offline/blocked or with no target, so subscribe to `view.write_phase` rather than showing immediate success.
- **Read and discard paused drafts**: Read unsent local edits with `inputs.pending(ref)` and subscribe to `inputs.changes` (not `watch(inputs, ...)`). Check `inputs.pendingTarget(ref)` (`'none' | 'match' | 'mismatch' | 'unknown'`, re-read on `inputs.changes`, `front.status`, or `front.peers`) to detect peer generation/connection drift while paused (`'match'` does not guarantee later write acceptance or ECU application). Call `inputs.discardPending()` to drop all unsent paused edits in the same `ManualInputs` scope (including edits for other ECUs in that scope) with 0 requests and no virtual-time advance. Drafts also clear automatically on time advance, disconnect, run replacement, or `inputs.close()`.
- **Prefer `@vehicle-sil/gui-client/ui` custom-screen binders over hand-rolled DOM wiring**:
  - `bindActionButton(front, button, { scope, peer?, isValid?, onCommit, onError? })`: gesture-pinned Run-targeted buttons (`scope: 'same-run'` for Stop/Force Stop across reconnect, `'run'` for Pause/peer ops, `'point'` for paused Step/Resume; requires active `pin.target !== null`, not idle Start Run; set `type="button"` inside `<form>`).
  - `bindNumberInput(front, ref, { input, form?, submit?, manual?, onInvalid?, onError? })`: shares `<vsil-number>`'s draft preservation, full-width normalization, range/integer validation, single-submit `<form>` commit, pause-epoch/run-boundary invalidation, and `ManualInputs` staging (prefer `<input type="text" inputmode="decimal">`).
  - `createPeerControlView(front, { tracker?, filterPeer? })`: read-only reactive per-peer Start/Stop operability (`state` + `launchEpoch`) plus `captureAction(peer)` / `isActionCurrent(pin)` press-to-release pinning (server-only dynamic refusals still surface on `PeerOpTracker` / `row.op.problem`).
- For programmatic paused writes outside a manual UI panel, use `const q = await variable.enqueue(value, { atMs })` -> `await run.time.step(ms)` (or `runUntil`) -> `await q.applied()`, or `run.stepAndRead(...)`. `applied()` (and `write()`) rejects with `'run-paused'` while stationary paused unless `{ allowPausedWait: true }` is passed (bounded by real-time `timeoutMs` and disconnect; use `{ allowPausedWait: true }` only when another actor will advance time).

## 4. Run lifecycle, stepping, and cleanup

Start a fresh run cleanly, drive virtual time, and tear down screen scopes without closing a shared `Front`:

```js
// Stop an active run before starting a new one (start() refuses with 'already-running').
if (front.run.current()) {
  await front.run.stop();
}

// Start paused at virtual time 0 and wait for confirmed initial holding + C++-proven initial catalog readiness.
const run = await front.run.start({ start_paused: true }, { waitUntil: 'ready' });
await inputs.step(10, inputs.capture()); // or run.time.step(10) when no ManualInputs owns the panel
await inputs.resume(inputs.capture());
await front.time.setSpeed(5); // or 'max'
await front.time.pause();
```

- **Step-0 initial parameters (`options.parameters` / `LaunchDraft.stageParameters`)**: Only required controllable ECUs (`step0_eligible === true`) are eligible targets; optional, disabled, or non-controllable participants are rejected before any write (`not-step0-target`, distinct from `unknown-variable`), and any invalid item in a batch issues zero writes. Staging distinguishes **receipt** (`all_queued === true` + valid `seq`) from **application** (which happens at the first step after resume or first `step()`). On partial receipt (`write-not-queued`), lost write/resume response, or post-start catalog failure (`not-ready`), the client never auto-resumes, auto-resends, or auto-stops—inspect the run state and `error.operation`, stop the run, and start a fresh run. Concurrent time commands from another tab or external client during Step-0 staging are outside the guarantee.
- **Teardown**: Call `inputs.close()` (and every unsubscribe function returned by `watch()`) when removing a screen or component. **Never call `front.close()` on a shared or borrowed `Front`** (such as `session.front`); call `close()` only on a dedicated handle returned by `connect(serverUrl, ...)` or `createFront(...)` that your code owns.
- **Desktop input**: Capture `inputs.capture()` (or `lifetime.capture()` on a `RunInputLifetime`) at gesture start (`pointerdown` / `keydown`) rather than `click`, and pass that pin on commit so a run replacement mid-gesture cannot hit the new run. For `<form>` text inputs, keep the captured pin across input `blur` until `submit` completes (clicking a Submit button blurs the input first), and return early on custom preset buttons when `aria-disabled="true"` or the control is not editable.

## 5. Honest observation and failure handling

Never display disconnected, stale, or missing readings as live values:

```js
const stopStatus = watch([front.status, front.clock], (status, clock) => {
  statusEl.textContent = `${status.link} / ${status.run} / ${clock.sim_ms ?? '-'} ms`;
  problemEl.textContent = status.problem?.message ?? '';
});

const stopVar = watch(front.variable('Engine.engine.speed'), (view) => {
  // While paused, view.condition.kind === 'paused' sets view.note ('the value at the paused time')
  // while view.stale stays false—never treat view.note !== null alone as stale.
  const current =
    !view.stale &&
    (view.condition.kind === 'live' || view.condition.kind === 'paused') &&
    view.peer_connected !== false &&
    view.availability !== 'inactive';
  valueEl.textContent = view.text === '' ? '-' : `${view.text}${view.unit ? ` ${view.unit}` : ''}`;
  noteEl.textContent = view.note ?? (view.availability === 'inactive' ? 'inactive' : '');
  valueEl.dataset.live = String(current);
});
```

- **Check `current_value` vs `value` and all `VariableView` flags (`0`/`false` are valid)**: Prefer `view.current_value` for live/current-connection meters (`0` and `false` preserved, never pending/in-flight writes; `null` while disconnected, awaiting post-restart/reconnect samples, held at `0 ms`, resuming from pause, or without `sample-provenance-v1`), and use `view.value` when inspecting retained historical or post-end readings (never `display_value` for meters). Inspect `view.condition` (including `condition.kind === 'live' && condition.reading.paused === true` right after Resume, and `condition.reading.holding === true` at 0 ms initial hold vs normal pause), `view.stale`, `view.peer_connected`, `view.availability` (`'unknown' | 'active' | 'inactive'`), and `view.note` (plus `view.can_write`, `view.why`, `view.write_phase`, `view.write_status`, and `view.problem` for writable controls).
- **Disconnect controls and allowed Stop**: When `status.link !== 'online'`, disable ordinary action/write controls and clear stale live charts/alarms, while keeping allowed **Stop** operable via `lifetime.isSameRun(pin)` when `controls.stop.ok && status.target !== null`. On run end (`ended` / `crashed`), reset/clear active indicators together so stale state from a previous run never lingers.
- **`view.problem` is `Reason | null` (no `.outcome`)**: `view.problem` only has `{ code, message }`—never read a nonexistent `view.problem.outcome`. Check `view.write_phase` (`'idle' | 'sending' | 'queued' | 'applied' | 'not-applied' | 'unknown'`) for badge/status text and `view.write_status` (`{ kind, seq?, value?, at_ms?, code?, message? }`) for details (converting `view.write_status` directly to a string produces `[object Object]`). Separate **receipt** (`queued`), **application** (`applied`), and **interrupted/uncertain wait** (`unknown` / `manual.queuedFailure`); when `manual.queuedFailure` is set, read `manual.queuedFailure.timeOutcome` (`'refused' | 'unknown'`) for the outcome of that screen's time command separately from the confirmed batch write receipt (`error.outcome` stays `'unknown'` because queued writes may apply on a later advance). Never claim success from `inputs.write() === true`, HTTP 200, or a matching measured value.
- **Recent live waveforms (`createWaveforms`) vs recorded timelines**: Use `createWaveforms(front, { history: 600, periodMs: 50 })` from `@vehicle-sil/gui-client/ui` for recent live plots; use virtual time `point.sampleMs` on the x-axis (never `Date.now()` / `performance.now()`), avoid interpolating across disconnect/restart gaps, and call `waves.close()` on teardown. Remember `createWaveforms` is a live display ring buffer reset on run switch—for full recorded virtual-time series, start with `record: [...]` and fetch `front.timeline()`.
- **Passing live CAN frames to external code**: `front.can.get().frames` holds lazy objects whose computed fields (`network`, `idHex`, `extended`, `rtr`, `fd`, `dataSpaced`, `j1939`) are prototype getters. Explicitly copy the 13 public `CanFrame` fields (`seq`, `atMs`, `deltaMs`, `network`, `id`, `idHex`, `extended`, `rtr`, `fd`, `dlc`, `dataHex`, `dataSpaced`, `j1939`) before passing frames to `JSON.stringify`, `structuredClone`, `postMessage`, or `{ ...frame }`.
- **Syncing custom input controls**: Use `view.display_value` (`pending -> sending -> queued -> confirmed value`) instead of `view.value` so controls do not briefly snap back to the old value while an in-run write is in flight. If you track a local "currently typing" flag, reset it when virtual time advances or the run changes so unsubmitted digits do not linger across steps.
- **Exact stop-point assertions in scripts/tests**: Do not assume `watch()` DOM callbacks have fired on the microtask when `step()` resolves. For deterministic reads at a stop point (with optional atomic writes), use `run.stepAndRead`:

```js
const res = await run.stepAndRead({
  writes: { 'Engine.engine.throttle': 50 },
  stepMs: 10,
  read: { rpm: 'Engine.engine.speed' },
});
if (res.readings.rpm?.status === 'observed') {
  console.log(res.time.to_ms, res.readings.rpm.value);
}
```

- **Handle `ActionError` by `outcome`**: Always show `error.message` to the operator and branch on `error.outcome`:
  - `error.outcome === 'refused'`: the server or client rejected the command before any side effect; safe to fix inputs and let the user try again.
  - `error.outcome === 'unknown'`: the command may already have taken effect (disconnect, timeout, or interrupted reply). **Never auto-retry or auto-advance**; inspect `front.status.get()`, `front.clock.get()`, `error.operation`, and current readings first.

## 6. Related skills and post-run analysis

- `vehicle-sil-scenarios`: discover variables with `check --json` and author `simulation.yaml` / YAML scenarios.
- `vehicle-sil-probe`: drive simulations headlessly from Python (`Launch`/`Serve`, `Control`).
- `vehicle-sil-debug`: inspect recorded `.timeline.json` and `.canlog` traces offline after a run ends.
- `vehicle-sil-ecu`: author C++20 ECUs and typed YAML Codec v1 definitions.
