# Custom HTML/CSS screen without Web Components (`gui_custom`)

[日本語](README.ja.md)

A small, runnable custom HTML/CSS screen built directly on `@vehicle-sil/gui-client` and `@vehicle-sil/gui-client/ui` with no `<vsil-*>` custom elements and no build step. If ready-made `<vsil-*>` Web Components fit your screen, start from [examples/gui_starter](../gui_starter/README.md) instead.

| File | Contents |
|---|---|
| `index.html` | Plain HTML markup with no inline scripts (`script-src 'self'` CSP compliant). |
| `main.js` | Loads `/vsil/vehicle-sil-gui-client.mjs` and `/vsil/vehicle-sil-gui-ui.mjs` (use `@vehicle-sil/gui-client` and `@vehicle-sil/gui-client/ui` with npm/bundlers), creates an owned `Front` via `createFront()`, mounts the screen, and closes everything on `pagehide`. |
| `screen.js` | Pure state helpers (`deriveReadingState`, `deriveInputState`, `copyPublicCanFrame`) and `mountCustomScreen()`. |
| `style.css` | Minimal light/dark theme for the custom screen. |

## What this example demonstrates

| Area | How it works in `screen.js` |
|---|---|
| Ordinary input | Shares one `front.createManualInputs()` across `front.variable(ref).bindRange(slider, { manual })`, `bindNumberInput(front, ref, { input, form, submit, manual, syncDisabled: false, ... })` (single-submit deduplication, `Esc` cancel, range validation, and pause/run/peer invalidation without custom form listeners), preset buttons bound with `bindActionButton(..., { scope: 'point', peer })`, **Step**, and **Resume**. While paused after Step 0, edits stay local (0 write requests) until that `ManualInputs` sends them once on Step or Resume; `draft-status` surfaces `manual.pendingTarget(ref)` and `manual.discarded`. |
| Run-targeted buttons | Uses public `bindActionButton` from `@vehicle-sil/gui-client/ui` for **Stop** (`scope: 'same-run'`), **Pause** (`scope: 'run'`), **Step 10 ms** / **Step 100 ms** / **Resume** (`scope: 'point'`), and ECU-targeted buttons (`peer` pinning `{ incarnation, connection_id }`). **Start** / **Start paused** stay outside `bindActionButton` because no target Run exists yet. |
| Explicit immediate send | Calls `variable.enqueue(50, { target, targets })` directly from a `bindActionButton(..., { scope: 'point', peer })` handler, bypassing `ManualInputs` pause staging. Displays **receipt** (`queued #seq`), **application** (`applied at <ms> ms`), and **interrupted wait** (`unknown`) separately without claiming success on `unknown` or auto-retrying. |
| Momentary press-and-hold | Uses `createMomentary()` + `bindMomentary()` (`80 %` while held, `20 %` on release/blur/hide/page exit) and surfaces `release_unconfirmed` if release cannot be confirmed. |
| Measured readings & recent waveform | Reads `view.current_value` directly (`?? '—'`, preserving `0` and `false`; `view.value` is kept only as `lastValue` for historical display), separates normal `ended` from `ended-error`, `disconnected`, `holding`, `paused`, `resuming`, and `inactive` in state text, and plots `createWaveforms()` points against virtual time (`sampleMs`) without interpolating across gaps (distinct from recorded timelines via `run.start({ record: [...] })` + `front.timeline()`). |
| Connection, Stop, and teardown | Disables ordinary controls while disconnected, keeps allowed **Stop** operable via `bindActionButton(..., { scope: 'same-run' })` when `controls.stop.ok` and `status.target !== null`, reads `view.problem` strictly as `Reason` (checking `view.write_phase`, `ActionError.outcome`, and `manual.queuedFailure.timeOutcome`), unsubscribes all listeners on teardown, and closes `front` only when `ownsFront: true`. |

## Run it

From the repository root (after building `/vsil/` once):

```sh
(cd gui/web && npm ci && npm run build:client)
uv run vehicle-sil-gui --launcher build/<preset>/tools/launch/vehicle_sil_launch \
  --web examples/gui_custom build/<preset>/examples/ecu_main/simulation.live.yaml
```

With the prebuilt tools and template project:

```sh
vehicle-sil-gui --web <path-to-gui_custom> simulation.yaml
```

For full API details, recipes, and TypeScript examples, see [gui/client/README.md](../../gui/client/README.md).
