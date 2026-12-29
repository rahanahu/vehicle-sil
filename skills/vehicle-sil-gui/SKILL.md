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

## 3. Ready-made `<vsil-*>` parts vs custom controls (`ManualInputs`)

Prefer `<vsil-*>` custom elements inside `<vsil-session>` (`<vsil-status>`, `<vsil-run-controls>`, `<vsil-time-controls>`, `<vsil-value>`, `<vsil-slider>`, `<vsil-momentary>`, `<vsil-write>`, `<vsil-scenario-select>`, `<vsil-case-select>`, `<vsil-scenario-result>`, `<vsil-timeline>`) whenever they fit. Inside `<vsil-session>`, the 4 ordinary input parts (`<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`) share `ManualInputs` paused local staging (`data-unsent`) with `<vsil-time-controls>` **Step** / **Resume**, whereas `<vsil-write>` and `<vsil-bus-gates>` pin the run on press and queue immediately on the ECU via `enqueue` / `enqueueVariables` (`data-write-status="queued"`, applied on the next virtual-time advance). For custom JS alongside them, reuse `const front = document.querySelector('vsil-session').front` rather than opening a second connection.

When building **custom UI controls** on a screen (numeric inputs, presets, toggles, **Step**, and **Resume**), create **one** `front.createManualInputs()` per control panel and route all ordinary edits/presets and time advances on that panel through it:

```js
import { ActionError, watch } from '/vsil/vehicle-sil-gui-client.mjs';

const front = document.querySelector('vsil-session').front;
const inputs = front.createManualInputs();
const throttleRef = 'Engine.engine.throttle';

// Edit or preset: buffers locally while paused; sends via writeLatest while running.
const pin = inputs.capture();
inputs.write(throttleRef, 50, pin); // returns false if refused

// Show unsent local edits separately from measured ECU readings.
const stopDraft = watch(inputs.changes, () => {
  const pending = inputs.pending(throttleRef);
  draftLabel.textContent = pending === null ? '' : `Pending: ${pending}`;
  stepButton.disabled = inputs.busy;
});

// Step or Resume sends the latest staged value per variable once, confirms queueing,
// and clears the draft automatically on advance, disconnect, or run replacement.
async function onStep(stepMs) {
  try {
    await inputs.step(stepMs, inputs.capture());
  } catch (error) {
    handleActionError(error);
  }
}
```

Key `ManualInputs` rules:
- **Gate writes on `can_write`**: Even right after `paused 0 ms` appears, `front.variable(ref).get().can_write` can briefly be `false` (`why.code === 'not-ready'`) until the variable catalog settles; gate custom write controls with `watch(front.variable(ref), (v) => { writeBtn.disabled = !v.can_write; })` before calling `inputs.write(...)`.
- **Avoid duplicate `ManualInputs` alongside `<vsil-session>` built-ins**: `<vsil-session>` already owns an internal `ManualInputs` shared by `<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, and `<vsil-time-controls>`. Do not create a separate `front.createManualInputs()` on the same control panel alongside those built-in `<vsil-*>` input/time elements; either use the built-in elements together, or route all custom edits and Step/Resume on that panel through a single `front.createManualInputs()`.
- Use `inputs.write(ref, value, pin)` (returns `boolean`) for ordinary UI controls and presets. `inputs.stage(ref, value, pin)` (returns `'running' | 'staged' | 'refused'`) is low-level only for integrating custom immediate write paths (such as `bindRange`); it does **not** send when it returns `'running'`. Do not create separate `ManualInputs` instances on the same control panel.
- For continuous sliders, prefer `front.variable(ref).bindRange(input, { manual: inputs })`; do not add an extra `write()`/`writeLatest()` inside an `onchange` handler on top of `oninput` or `bindRange()` (avoid double-sending). Note that `writeLatest()` returns `void` and silently ignores calls while offline/blocked or with no target, so subscribe to `view.write_phase` rather than showing immediate success.
- Read unsent local edits with `inputs.pending(ref)` and subscribe to `inputs.changes` (not `watch(inputs, ...)`). Drafts clear automatically on time advance, disconnect, run replacement, or `inputs.close()`, so nothing carries over into the next run.
- Direct `front.variable(ref).write(value)` is an immediate in-run write that waits for application and is **refused while paused** (`ActionError` with `code: 'run-paused'`, `outcome: 'refused'`). Do not use `variable.write()` for a control meant to stage or work while paused.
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

- **Check all `VariableView` flags**: `view.value`, `view.display_value`, `view.text`, `view.unit`, `view.stale`, `view.condition`, `view.peer_connected`, `view.availability` (`'unknown' | 'active' | 'inactive'`), and `view.note` (plus `view.can_write`, `view.why`, `view.write_phase`, and `view.write_status` for writable controls).
- **Reset live UI state together on disconnect or run end**: When `status.link !== 'online'` or `status.run === 'ended'` (or `'crashed'`), reset/clear buttons (disabled/pending states), live charts, active alarms, and status indicators together so stale controls or alerts from a previous session never linger.
- **`write_phase` vs `write_status`**: Render `view.write_phase` (`'idle' | 'sending' | 'queued' | 'applied' | 'not-applied' | 'unknown'`) for status text or badges. `view.write_status` is the detailed `WriteStatus` object (`{ kind, seq?, value?, at_ms?, code?, message? }`)—converting it directly to a string produces `[object Object]`.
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
