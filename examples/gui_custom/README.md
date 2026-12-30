# Custom HTML/CSS screen without Web Components (`gui_custom`)

[日本語](README.ja.md)

A small, runnable custom HTML/CSS screen built directly on `@vehicle-sil/gui-client` and `@vehicle-sil/gui-client/ui` with no `<vsil-*>` custom elements and no build step. If ready-made `<vsil-*>` Web Components fit your screen, start from [examples/gui_starter](../gui_starter/README.md) instead.

| File | Contents |
|---|---|
| `index.html` | Plain HTML markup with no inline scripts (`script-src 'self'` CSP compliant). |
| `main.js` | Loads `/vsil/vehicle-sil-gui-client.mjs` and `/vsil/vehicle-sil-gui-ui.mjs`, creates an owned `Front` via `createFront()`, mounts the screen, and closes everything on `pagehide`. |
| `screen.js` | Pure state helpers (`deriveReadingState`, `deriveInputState`, `copyPublicCanFrame`) and `mountCustomScreen()`. |
| `style.css` | Minimal light/dark theme for the custom screen. |

## What this example demonstrates

| Area | How it works in `screen.js` |
|---|---|
| Ordinary input | Binds `<input type="range">` with `front.variable(ref).bindRange(slider, { manual })` (no extra `input`/`change` write listeners), submits the numeric form only on `submit` (`preventDefault()`, avoiding Enter + `change` double-sends while allowing intentional re-application of the same value), and routes presets, **Step**, and **Resume** through the same `front.createManualInputs()`. While paused after Step 0, edits stay local (0 write requests) until that `ManualInputs` sends them once on Step or Resume. |
| Explicit immediate send | Calls `variable.enqueue(50, { target })` directly, bypassing `ManualInputs` pause staging. Displays **receipt** (`queued #seq`), **application** (`applied at <ms> ms`), and **interrupted wait** (`unknown`) separately without claiming success on `unknown` or auto-retrying. |
| Momentary press-and-hold | Uses `createMomentary()` + `bindMomentary()` (`80 %` while held, `20 %` on release/blur/hide/page exit) and surfaces `release_unconfirmed` if release cannot be confirmed. |
| Measured readings & recent waveform | Reads `view.value` (never `display_value`), keeps `0` and `false` as valid values, separates 0 ms initial hold (`holding`) from normal pause, and plots `createWaveforms()` points against virtual time (`sampleMs`) without interpolating across gaps (distinct from recorded timelines via `run.start({ record: [...] })` + `front.timeline()`). |
| Connection, Stop, and teardown | Disables controls while disconnected, keeps allowed **Stop** operable via `lifetime.isSameRun(pin)` when `controls.stop.ok` and `status.target !== null`, reads `view.problem` strictly as `Reason` (checking `view.write_phase` and `ActionError.outcome`), unsubscribes all listeners on teardown, and closes `front` only when `ownsFront: true`. |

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
