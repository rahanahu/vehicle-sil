# Starter for your own screen (gui_starter)

[日本語](README.ja.md)

A screen of your own for the GUI server (`vehicle-sil-gui`) to serve, made of standard `<vsil-*>` Web Components: you place elements such as `<vsil-slider variable="Engine.engine.throttle">` in an HTML file and they work, with no script and no build step. Copy it and change the variable names to your ECU's. The guide [Build your own screen for the browser GUI](../../docs/howto/gui-screen.md) walks you through that.

> [!TIP]
> **Standard Web Components vs custom HTML/CSS**: stay with this starter (`examples/gui_starter`, shipped in `tools/current/gui_starter/`) when `<vsil-*>` elements fit your layout. If you want your own HTML/CSS sliders, numeric fields, gauges, waveforms, and buttons without `<vsil-*>`, start from the runnable custom HTML/CSS example in [examples/gui_custom](../gui_custom/README.md) (`view.current_value`, `bindRange(input, { manual })` + shared `ManualInputs` `step`/`resume`, explicit `enqueue`, momentary, non-interpolating `createWaveforms`, and mid-run reload recovery). `examples/gui_custom` is in the repository (at the matching release tag) and is not bundled inside `tools/current/`.

| File | Contents |
|---|---|
| `index.html` | The screen: the parts, and a few lines of markup for the script. |
| `main.js` | A small script of your own for what the parts do not have: a display and a button. |
| `style.css` | Your screen's theme layered on top of the baseline stylesheet `/vsil/vehicle-sil-elements.css` (which handles `[hidden]`, `.tabnum`, spacing, caution vs error states, and `forced-colors`). |

The parts, baseline CSS, and library are not in this directory: the page loads them from the GUI server (`/vsil/vehicle-sil-elements.css`, `/vsil/vehicle-sil-gui-elements.mjs`, and `/vsil/vehicle-sil-gui-client.mjs`).

Use a mouse and keyboard for this screen. Touch, multitouch, pen and mixed input involving these devices are unsupported and can still send commands. If the run changes while you hold a control, release it and make a new selection. The custom **Throttle to 100 % (while running)** button demonstrates an in-run direct API write (`throttle.write(100, { target: run.target })`) pinned to the active run on click; while paused, a direct `write()` that waits for ECU application would be refused (`run-paused`), so the button disables and directs you to the **Throttle** slider (`<vsil-slider>`), which stages unsent edits locally in the session's `ManualInputs` until **Step** or **Resume** sends the batch (as do `<vsil-number>`, `<vsil-select>`, and `<vsil-switch>`). By contrast, `<vsil-write>` pins the active run on press and immediately queues its value on the ECU (`variable.enqueue(value)`, `data-write-status="queued"`) rather than staging locally in `ManualInputs`; while paused, that queued write takes effect when **Step** or **Resume** next advances virtual time.

## Run it (first steps)

Pass a copy of this directory (or the starter directory itself) to `vehicle-sil-gui --web`.

| Use | Commands |
|---|---|
| Prebuilt tools (`tools/current`) | Run from your project directory (the one with `simulation.yaml`): `export PATH="$PWD/tools/current/bin:$PATH"`, then `cp -r tools/current/gui_starter my-screen`, then `vehicle-sil-gui --web my-screen simulation.yaml` (or pass `--web tools/current/gui_starter` directly to try it as is). |
| Repository | Build the `/vsil/` client bundle once, then start the server (commands below). |

In the repository, run this from the root:

```sh
(cd gui/web && npm ci && npm run build:client)    # build/gui-client/: the files that the server serves under /vsil/
uv run vehicle-sil-gui --launcher build/<preset>/tools/launch/vehicle_sil_launch \
  --web examples/gui_starter build/<preset>/examples/ecu_main/simulation.live.yaml
```

### Verify the lifecycle on screen

The browser opens the URL that the server printed (including `#token=...`) and shows "My vehicle-sil screen".

| Lifecycle step | Action | What appears on screen |
|---|---|---|
| Open | Load the printed `#token=...` URL | `<vsil-status>` says `ready`. Variables report they are unavailable (no run). **Throttle to 100 % (while running)** is disabled (`Start a run to send a direct write.`). |
| Launch | Click **Start** (or check **Start paused** first, then click **Start**) | `<vsil-status>` shows `running` with virtual time (or `paused` at `0 ms` when started paused). The slider and live values come alive. |
| Input & observe (running) | Move **Throttle**, then click **Throttle to 100 % (while running)** | Releasing the slider writes immediately and changes **Engine speed** (`<vsil-value>` and the custom `role="meter"` gauge in `main.js`). Clicking **Throttle to 100 % (while running)** directly writes `100`, moves the slider to `100`, and raises the gauge. |
| Input & observe (paused) | Click **Pause**, move **Throttle** to `40`, then click **Step** and **Resume** | While paused, **Throttle to 100 % (while running)** disables with inline guidance to use the **Throttle** slider for **Step** / **Resume** (clicking it sends nothing and keeps `40` staged). The custom gauge keeps showing the valid `view.current_value` at the paused time (`view.note` explains it is paused). **Step** applies `40` and advances by the step size; **Resume** continues and re-enables direct write. |
| Stop | Click **Stop** | `<vsil-status>` says `The run was stopped by a stop request without errors`. Inputs disable, `<vsil-value>` dims as the last value of the ended run, the custom live gauge clears (`—` with no unit, fill/needle hidden, `aria-valuenow` removed because `view.current_value === null`), and any custom button error clears. |
| Rerun | Click **Start** again (or pick a scenario under **Scenario** and click **Start**) | A fresh run starts with live values. With a scenario, the run finishes on its own, shows `passed` / `failed` per step, and reveals `<vsil-timeline>`. |

Variables appear when the launcher has a Control Server. In the example ECUs, `Engine.engine.throttle` drives `Engine.engine.speed`.

### Replace one variable with your own ECU

Change the `variable` attributes in `index.html` (and the variable names in `main.js`) to `<Participant>.<variable>`, split at the first dot (for example, `Engine.engine.throttle` is participant `Engine`, variable `engine.throttle`). To list your configuration's participant and variable names, see [Step 2 in the custom screen guide](../../docs/howto/gui-screen.md#step-2-find-the-name-of-the-variable-to-show).

### When it does not work

| Symptom | What to check |
|---|---|
| `missing or wrong token` banner | Open the exact URL the server printed, including `#token=...` (pasting a new `#token=...` URL into an already-open tab on the same port does not reload the page, so open a new tab or reload after pasting; or start with `--no-auth` on a trusted local machine). |
| Blank screen or browser console CSP error | The server enforces `script-src 'self'`: keep custom JS in an external file such as `main.js` and bind clicks with `addEventListener`, never inline `<script>` or `onclick="..."`. |
| `there is no index.html in it` or `it has package.json` | Pass `--web` the directory containing `index.html` (for a framework app, its built `dist/` folder, not the project root). |
| `this variable is not in the current run` or `-` | Check `<Participant>.<variable>` spelling with `vehicle_sil_launch check --json <config>` and confirm the launcher was built with a Control Server. |

## Make it your own screen

Copy the starter to another directory and build your screen there.

| Use | Command to copy |
|---|---|
| Prebuilt tools (`tools/current`) | `cp -r tools/current/gui_starter my-screen` |
| Repository | `cp -r examples/gui_starter my-screen` |

Then start the server with `--web my-screen`. It takes the directory that contains `index.html`; for the serving rules (which files are served, CSP, token), see "Reference for your own screen" in [docs/gui-custom-screen.md](../../docs/gui-custom-screen.md#reference-for-your-own-screen).

There are 3 layers, and you use only as many as you need:

| Layer | You write | Read |
|---|---|---|
| Parts only | HTML: the elements of `index.html` with your variable names, and CSS. | The table below |
| A script of your own | `main.js`: what the parts do not have (a display, a button, a rule). It uses the same connection as the parts. | "[The front door](../../gui/client/README.md#the-front-door-connect)" in `gui/client/README.md` |
| A project with a framework | A project with a build. The parts are custom elements, so any template can contain them. | The end of this page |

### Parts only

| Element | What it does | Attributes |
|---|---|---|
| `<vsil-status>` | The connection, the run, the virtual time and the one problem | none |
| `<vsil-run-controls>` | Start, Stop and Stop without waiting. It starts the file of the last run (at first, the file that the server was started with). | `start-paused`, `record-can`, `record-events`, `label-*` |
| `<vsil-time-controls>` | Pause, Resume, Step, Run until and the speed | `speeds`, `step-ms` |
| `<vsil-value>` | A value with its unit; a bool shows as `on` and `off` text (a lamp, with CSS) | `variable`, `on`, `off`, `quiet` |
| `<vsil-slider>` | A number in the variable's range, written when the knob is released | `variable`, `quiet` |
| `<vsil-momentary>` | Press-and-hold button writing `on` while held and `off` on release / blur / unload | `variable`, `on`, `off`, `allow-while-paused`, `label`, `quiet` |
| `<vsil-write>` | A button that pins the run on press and immediately queues one value on the ECU (applies on the next step when paused) | `variable`, `value`, `label` |
| `<vsil-scenario-select>`, `<vsil-case-select>`, `<vsil-scenario-result>` | The scenario and case of the next run, and its steps, parameters and result | none |
| `<vsil-timeline>` | The timeline of the scenario run, in the `<vehicle-sil-timeline>` that you put inside it (it adds one when there is none). Its attributes (`compact`, `hide`, `lang`) are yours. The page loads the element's script: `<script src="/timeline/vehicle-sil-timeline.js">`. | none |

A variable is written `<participant>.<variable>`, cut at the first dot (`Engine.engine.throttle` is the participant `Engine` and the variable `engine.throttle`). To find the names of your ECUs, see "Step 2: Find the name of the variable to show" in the guide. If a name is wrong, the part says that the variable is not in this run. The complete list of the parts and what they promise (the connection, the markup and the `data-*` attributes to style) is "Parts" in [gui/client/README.md](../../gui/client/README.md#parts-custom-elements).

### A script of your own

Use `const session = document.querySelector('vsil-session')` in `main.js`. The parts share `session.front`, `session.draft` and `session.speedPreference`.

| In `main.js` | What it shows |
|---|---|
| `watch(client.variable('Engine.engine.speed'), fn)` | A custom accessible gauge (`role="meter"`) driven directly by `view.current_value`: preserves `0` / `false` (and valid paused values with `view.note`), and clears text, unit, fill, needle, and `aria-valuenow` when `view.current_value === null`. Keep `view.value` for last-observed history only and `view.display_value` for input sync. |
| `watch([client.status, throttle], renderFloor)` + `throttle.write(100, { target: run.target })` | An in-run direct operation of your own: stays disabled with inline slider guidance while paused or idle, pins writes to the active run (`run.target`), clears stale errors on stop/replacement, and catches `ActionError` (`outcome`: `refused` or `unknown`). |

Add `<vsil-config-select>` under the same session to choose a file. Custom buttons can use `session.draft.check()` and `session.draft.start()` with the same settings.

### Connect a network outside

To connect a `can` or `ethernet` network of your configuration file to a real bus, add `<vsil-connect network="<network>">` (where it is connected in the next run; it starts at SIL Kit only and lists the targets of the GUI server's PC only when it is opened) and `<vsil-outside>` (the connected networks while the run goes). The starter has neither, because the network names are those of your configuration file. The GUI defaults to 1x when speed is omitted. Set a different starting speed with `document.querySelector('vsil-session').speedPreference.setPreferred(2)`. External devices continue on wall-clock time, so check their timing and bandwidth. Set the draft's `time_policy` to `'free'` if you also need pause and step. How to read a request file of a test bench into the next run and save one is in "Connect a network outside (optional)" in the [guide](../../docs/howto/gui-screen.md#connect-a-network-outside-optional).

### A project with a framework

The library comes as a typed npm package (`.tgz`) with the parts. Run `npm install @vehicle-sil/gui-client@<version>` in your project, with the version of your GUI server (or `npm install <that .tgz>`), then import it as `@vehicle-sil/gui-client`. It has no dependencies.

| Source | Location |
|---|---|
| Prebuilt tools (`tools/current`) | `tools/current/client/vehicle-sil-gui-client-<version>.tgz` |
| Releases page | The same file |
| npm registry | The same file, as `@vehicle-sil/gui-client` |
| Repository | Run `npm run pack:client` in `gui/web`. It creates `build/gui-client/vehicle-sil-gui-client-<version>.tgz`. |

```ts
import '@vehicle-sil/gui-client/elements'; // defines the parts: write <vsil-slider ...> in your templates
import { ActionError, watch } from '@vehicle-sil/gui-client';

const client = document.querySelector('vsil-session')!.front;
watch([client.variable('Engine.engine.speed')], (view) => console.log(view.text, view.unit));
try {
  await client.variable('Engine.engine.throttle').write(60);
} catch (error) {
  if (error instanceof ActionError) console.log(error.code, error.message, error.outcome);
}
```

- `npm run pack:client` type-checks this example and the other Vanilla `ts` examples below against the built package types (`nodenext` and `bundler`), and `npm run verify:consumers` also checks the Angular example below with `ngc` (`strictTemplates: true`). They check types only and do not execute the calls.
- Through the front door only, a screen starts paused (`waitUntil: 'ready'` waits for the step-0 hold and variable catalog without a manual status loop), enqueues an input, steps, observes output, resumes, pauses, stops, and can rerun using `session.front`:

```ts
import { ActionError } from '@vehicle-sil/gui-client';

import '@vehicle-sil/gui-client/elements';
const front = document.querySelector('vsil-session')!.front;
await front.synced();
let run: Awaited<ReturnType<typeof front.run.start>> | undefined;
let unsubscribe = () => {};
try {
  run = await front.run.start({ start_paused: true }, { waitUntil: 'ready', timeoutMs: 30_000 });
  unsubscribe = run.variable('Engine.engine.speed').subscribe((view) => console.log(view.text, view.unit));
  const queued = await run.variable('Engine.engine.throttle').enqueue(60); // resolves once queued by the ECU
  await run.time.step(100); // resolves when 100 ms of simulated time have passed and the run is paused again
  await queued.applied();
  await run.time.resume();
  await run.time.pause(); // pause again when you like; `resume()` goes on
} catch (error) {
  if (error instanceof ActionError) console.log(error.code, error.message, error.outcome);
  else throw error;
} finally {
  unsubscribe();
  await run?.stop().catch(() => undefined); // never leave the run behind
}
```

- `front.clock` has `sim_ms`, the virtual time in ms; it is `null` before a run (the type is `number | null`), so check for `null` before you show it.
- To play a scenario, choose one of the scenario files next to the start-up file (`scenarios()` takes `{ file }` for another configuration file; give the same `file` to `run.start`) and await `run.done()`. A run with a scenario refuses writes (`scenario-running`), so this example writes nothing:

```ts
import '@vehicle-sil/gui-client/elements';
const front = document.querySelector('vsil-session')!.front;
await front.synced();
const [scenario] = await front.scenarios(); // the list is empty if there are none
if (scenario) {
  const run = await front.run.start({ scenario: scenario.path });
  const result = await run.done({ timeoutMs: 600_000 });
  console.log(result.ok, result.message);
}
```

- To turn a `Readable` into an Angular signal, subscribe in an injection context and unsubscribe when the component goes (`DestroyRef`):

```ts
import { DestroyRef, inject, signal } from '@angular/core';
import type { Readable } from '@vehicle-sil/gui-client';

/** An Angular signal that follows a `Readable` (call it in an injection context). */
export function readableSignal<T>(readable: Readable<T>) {
  const destroyRef = inject(DestroyRef); // first: it throws outside an injection context, before anything is subscribed
  const state = signal(readable.get());
  destroyRef.onDestroy(readable.subscribe((value) => state.set(value)));
  return state.asReadonly();
}
```

- Every state is a `Readable`: a read-only value with `get()` and `subscribe(fn)`. To turn it into your framework's state (React `useSyncExternalStore`, a Vue `ref`, a Svelte store, an Angular signal and so on), convert it with `subscribe` (the signal above is an example; the package itself has no framework code).
- For baseline `<vsil-*>` styles in Vite/bundler builds, import `@vehicle-sil/gui-client/elements.css` alongside `@vehicle-sil/gui-client/elements`.
- To develop on a development server (Vite and others) while connected, pass `vehicleSilViteProxy()` from `@vehicle-sil/gui-client/vite` to `server.proxy` in `vite.config.ts` and see "Use a development server" in [docs/gui-custom-screen.md](../../docs/gui-custom-screen.md#use-a-development-server).
