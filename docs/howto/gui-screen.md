# Build your own screen for the browser GUI

[日本語](../ja/howto/gui-screen.md)

In this guide you copy the screen template (`gui_starter`), change the variable names in it to your ECU's so that it shows one ECU variable, and have the GUI server (`vehicle-sil-gui`) serve it. The screen is made of ready-made parts (`<vsil-slider>`, `<vsil-value>` and others), so you write HTML and no script; it needs no build. Each "Verify" section shows how to verify in a browser and, where that is possible, without one (with `curl`; in step 4 also with Node.js). The prerequisites below say what each way needs.

Your own screen replaces the sample screens. To have both on the same run while you build your screen, serve it from a development server (see "[Use a development server](../gui-custom-screen.md#use-a-development-server)" in gui-custom-screen.md). To keep them and add a part for your ECU, write a custom panel instead; "Build your own screen" in [gui-custom-screen.md](../gui-custom-screen.md#build-your-own-screen) compares the ways, and the 3 layers of building one (parts only, a script of your own, a project with a framework).

Use a mouse and keyboard for this screen. Touch, multitouch, pen and mixed input involving these devices are unsupported and can still send commands. If the run changes while you hold a control, release it and make a new selection. For a fixed value, use `<vsil-write>` to bind the press to the original run.

## Prerequisites

| Requirement | Details |
|---|---|
| Template project | You have done step 1 of [Create your first ECU](first-ecu.md): the ECUs are built and the tools' `bin` directory is in `PATH`. |
| Python | 3.11 or later. If you have [uv](https://docs.astral.sh/uv/), uv installs Python and the packages. |
| A browser | To verify on the screen. Use one on the same computer as the GUI server. |
| `curl` | To verify without a browser. |
| Node.js | 22 or later. Only to read a value without a browser (the last part of step 4). |

Run the commands in the template project directory (the one that contains `simulation.yaml`). `python3 get_tools.py` links `tools/current` to the unpacked `tools/vehicle-sil-tools-<version>-<platform>/` directory; set `TOOLS` to it and put its `bin` directory in `PATH` (again in every new shell):

```sh
TOOLS=tools/current                    # symlink created by get_tools.py (or set tools/vehicle-sil-tools-<version>-<platform>)
export PATH="$PWD/$TOOLS/bin:$PATH"    # vehicle-sil-gui and vehicle_sil_launch
```

If you use a repository build, use these replacements:

| | Template project | Repository (run in the root) |
|---|---|---|
| Screen template | `$TOOLS/gui_starter/` | `examples/gui_starter/` |
| Library and parts | The GUI serves them to the screen (`/vsil/`) | Build them once with `(cd gui/web && npm ci && npm run build:client)`; the GUI server serves them from `build/gui-client/`. |
| Start command | `vehicle-sil-gui --web my-screen simulation.yaml` | `uv run vehicle-sil-gui --launcher build/<preset>/tools/launch/vehicle_sil_launch --web my-screen build/<preset>/examples/ecu_main/simulation.live.yaml` |
| Launcher and ECUs | `vehicle_sil_launch`, `bin/engine_ecu` | `build/<preset>/tools/launch/vehicle_sil_launch`, the executables in `build/<preset>/examples/ecu_main/` |

## Overview

| Step | What you do | What you get |
|---|---|---|
| 1 | Copy the screen template and serve it as is | `my-screen/` and the template screen |
| 2 | Find the name of the variable to show | The participant name `Engine` and the variable name `engine.speed` |
| 3 | Change the screen to show one variable | `my-screen/index.html` |
| 4 | Serve the screen and verify that the value appears | A screen that shows the engine speed |

## Step 1: Copy the screen template and serve it

Copy the screen template to `my-screen/`, then start the GUI server and pass that directory with `--web`.

```sh
cp -r "$TOOLS/gui_starter" my-screen
vehicle-sil-gui --web my-screen simulation.yaml   # opens a browser (add --no-browser to only print the URL); Ctrl+C stops it
```

`my-screen/` contains these files:

| File | Contents |
|---|---|
| `index.html` | The screen |
| `main.js` | A small script of your own for what the parts do not have (a display, a button) |
| `style.css` | The styles for the parts |
| `README.md` | A description of the template (not served) |
| `README.ja.md` | The same description in Japanese (not served) |

`index.html` loads the baseline stylesheet, the parts, and the library from the GUI server, not from `my-screen/`: `/vsil/vehicle-sil-elements.css` (optional zero-build baseline styles for `[hidden]`, `.tabnum`, caution vs error states, and `forced-colors`), `/vsil/vehicle-sil-gui-elements.mjs` (the parts), `/vsil/vehicle-sil-gui-client.mjs` (the library that the parts and `main.js` import), and `/timeline/vehicle-sil-timeline.js`. If one of them returns 404, see "Files served under `vsil/`" in [gui-custom-screen.md](../gui-custom-screen.md#files-served-under-vsil).

### Verify the template screen

The terminal prints a URL, and the browser opens a screen titled "My vehicle-sil screen". To start the server without opening a browser, add `--no-browser`. You can trace the full run lifecycle right away on the template screen:

1. **Launch**: click **Start** (the top status line changes to `running` with virtual time) — or check **Start paused** before clicking **Start** to hold at `0 ms`.
2. **Input & observe**: move the **Throttle** slider (`<vsil-slider>`) and watch **Engine speed** (`<vsil-value>` and the custom `role="meter"` gauge in `main.js`) update. While running, clicking **Throttle to 100 % (while running)** sends an immediate direct write (`100`). While paused, that direct-write button disables with guidance to use the **Throttle** slider instead, which stages edits until you click **Step** or **Resume**.
3. **Stop & rerun**: click **Stop** (values dim as the last values of the ended run), then click **Start** again to start a fresh run on the same server.

```text
http://127.0.0.1:36917/#token=<a token that changes at every start>
vehicle-sil-gui: open the URL above (it has the token); Ctrl+C stops the server
```

To verify without a browser, fetch the part of the printed URL before `#` with `curl` from another terminal. The port changes at every start, so take it from the printed URL (for a fixed port, use `--port`). The server serves the screen files without the token.

```sh
URL='<the URL that the server printed>'
BASE="${URL%%/#*}"
curl -s "$BASE/" | grep '<title>'
```

```text
    <title>My vehicle-sil screen</title>
```

When you are done, stop the GUI server with Ctrl+C. From another terminal, `kill <PID>` (SIGTERM) also stops it.

### Troubleshoot serving the template

| Symptom | Cause | Fix |
|---|---|---|
| `there is no index.html in it`, and the exit code is 2 | The directory you passed has no `index.html`. | Pass a directory that contains `index.html`. |
| `it has package.json, so it is the project and not its build`, and the exit code is 2 | You passed the project directory, not its build output. | Pass the build output directory (such as `dist/`). |
| One sentence, `missing or wrong token: send Authorization: Bearer <token>, the token in the URL the server printed (#token=...)` | You opened a URL without `#token=` against a server with token authentication enabled (the sentence appears once on the page: in `<vsil-status>`, or in the first part when the page has none; every part carries `data-error`). | Open the URL that the terminal printed, including everything after `#token=` (if pasting a new `#token=...` URL into an already-open tab on the same port, open a new tab or reload after pasting because fragment-only changes do not reload the page; or start with `--no-auth` in a trusted local environment). |
| Blank screen or browser console CSP error | The page uses an inline `<script>` or `onclick="..."` handler (`vehicle-sil-gui` enforces `script-src 'self'`). | Put custom code in an external file (such as `main.js`) loaded with `<script type="module" src="main.js"></script>` and bind handlers with `addEventListener`. |
| A value stays `-` or says `this variable is not in the current run` | No run has started, the `<Participant>.<variable>` name does not match the configuration, or the launcher has no Control Server. | Click **Start**, check the variable names in [Step 2](#step-2-find-the-name-of-the-variable-to-show), and confirm the launcher includes a Control Server. |

## Step 2: Find the name of the variable to show

A variable is identified by a participant name and a variable name. Find the names with one of these methods:

| Method | Best for |
|---|---|
| `participants[].variables[]` in the output of `vehicle_sil_launch check --json <configuration file>` | Looking up the variables of all ECUs in the configuration file before a run |
| `variables[]` in the `--describe` output of the ECU executable (`bin/engine_ecu --describe`) | Looking up one ECU |
| `session.variables.peers[].variables[]` of `GET api/session` during a run | Looking up variables including the monitoring variables that are added during the run |

This guide uses the first method to list the variables that the ECUs declare (those with `builtin` false):

```sh
vehicle_sil_launch check --json simulation.yaml | python3 -c "
import json, sys
for p in json.load(sys.stdin)['participants']:
    for v in p['variables']:
        if not v['builtin']:
            print(p['name'], v['name'], v['type'], v['causality'], v['unit'], v['description'], sep=' | ')
"
```

### Verify the variable name

The list has the variables that the ECUs of the configuration file declare: the 4 of the template here, and those of your own ECUs if you use them. Each line shows the participant name, the variable name, the type, the direction (input or output), the unit and the description. The ECU author writes the description, and it can be empty. If the name and the description do not tell you which variable you need, ask the ECU author.

```text
Engine | engine.throttle | real | input | % | accelerator pedal position
Engine | engine.speed | integer | output | rpm |
Dashboard | dashboard.engine_speed | integer | output | rpm | the speed shown
Dashboard | dashboard.engine_lost | bool | output |  | no engine speed for more than 300 ms (it comes every 100 ms)
```

This guide shows `engine.speed` (the engine speed) of `Engine`. `output` variables are read-only; `input` variables can be written. In the parts, in scenarios and in dashboard files, write it as `Engine.engine.speed` (the participant name, a dot, the variable name; the name is cut at the first dot, so a participant name with a dot needs `{ peer, name }` in a script).

### Troubleshoot the variable lookup

| Symptom | Cause | Fix |
|---|---|---|
| `vehicle_sil_launch` or `vehicle-sil-gui` is not found | The tools' `bin` directory is not in `PATH` (each new shell needs it again). | Run the `TOOLS=...` and `export PATH=...` lines of "[Prerequisites](#prerequisites)". |

## Step 3: Change the screen to show one variable

The template is a page of parts. A part is an HTML element that draws one thing and does its job by itself, so `<vsil-value variable="Engine.engine.speed">` shows that variable with no script. To show your variable, you change the `variable` attribute to the participant name and the variable name from step 2, joined by a dot (`Engine.engine.speed`; the name is cut at the first dot).

To see how little a page needs, replace `my-screen/index.html` with the following. The page loads the parts from the GUI server (`/vsil/`), so there is nothing to copy. It loads them with `src`, because the CSP that the GUI server adds blocks inline `<script>`.

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Engine speed</title>
    <link rel="stylesheet" href="/vsil/vehicle-sil-elements.css" />
    <script type="module" src="/vsil/vehicle-sil-gui-elements.mjs"></script>
  </head>
  <body>
    <h1>Engine speed</h1>
    <vsil-session>
      <vsil-status></vsil-status>
      <vsil-run-controls></vsil-run-controls>
      <p>Engine.engine.speed: <vsil-value variable="Engine.engine.speed"></vsil-value></p>
    </vsil-session>
  </body>
</html>
```

The parts of this page:

| Element | What it shows or does |
|---|---|
| `<vsil-status>` | The connection, the run, the virtual time and the one problem to tell you now (such as a refused start) |
| `<vsil-run-controls>` | **Start** and **Stop**. **Start** runs the file of the last run (at first, the configuration file that you gave the server at startup). Unless the page chooses a speed, the run goes at real time (see below). |
| `<vsil-value variable="...">` | The value with its unit. When it is not a live value, a sentence says why (no run yet, paused, stale, the run has ended). |

Attributes of `<vsil-value>` that this page does not use:

| Attribute | Meaning |
|---|---|
| `on`, `off` | For a bool variable: the words to show for true and false (`on="LOST" off="ok"` shows `LOST` or `ok`). Without them it shows `on` and `off`. |
| `no-unit` | Leave the unit out (`1200` instead of `1200 rpm`). |

All the parts and their attributes are in "Parts" in [gui/client/README.md](../../gui/client/README.md#parts-custom-elements): besides `<vsil-slider>`, `<vsil-value>`, and `<vsil-write>`, the library also provides typed input parts (`<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, `<vsil-momentary>`), per-bus directional disconnect controls (`<vsil-bus-gates>`), time controls, and configuration/scenario selectors (`<vsil-variant-select>`, `<vsil-scenario-select>`, `<vsil-case-select>`, `<vsil-scenario-result>`). To pass a `variant` or typed `params` from a custom screen, update the owner draft (`owner.draft.update({ variant, params })`) or pass `Intent` (including `session.intent` to re-run with the same settings) to `front.run.start()`. For Vite or other bundler projects, import `@vehicle-sil/gui-client/elements.css` for the same baseline stylesheet and use `vehicleSilViteProxy()` from `@vehicle-sil/gui-client/vite` to proxy `/api`, `/ws`, `/vsil`, `/timeline`, `/panels`, and `/can-exports` to `vehicle-sil-gui`.

Use `const owner = document.querySelector("vsil-session")` in these examples. While idle, set the next target speed with `owner.speedPreference.setPreferred("max")`.

The page has no script, so `main.js` is no longer used and you can delete `main.js` and `style.css` (if you keep `main.js` from the template, replace `<Participant>.<variable>` in both `index.html` and `main.js`; see `examples/gui_starter/README.md` for how `main.js` handles in-run direct writes alongside `<vsil-slider>` paused staging). Linking `/vsil/vehicle-sil-elements.css` gives sensible defaults for `[hidden]`, `.tabnum`, spacing, `.vsil-caution` vs error styling, and `forced-colors`, and you can override or replace it using the `data-*` attributes shown in the template's `style.css`.

Some details of this page:

| What | Details |
|---|---|
| Names | A name that is not in this run does not make an error in the page: the part shows "this variable is not in the current run: check the names (ECU and variable)". |
| One connection | The parts and `main.js` use the enclosing `<vsil-session>` element’s `front`. Calling `connect()` separately can open a second connection. A refused start, stop or time operation shows in `<vsil-status>`. A refused write of a variable shows next to the part that shows that variable (the slider, for example), and in the `ActionError` that your own script receives. |
| Why a button cannot be used | A part that cannot do its job now (**Stop** with no run) has `aria-disabled="true"` and the code of the reason in `data-reason`. The sentence is read by a screen reader; empty descriptions and self-evident `QUIET` reasons (`not-running`, `offline`, `connecting`, `already-running`, `paused`, `not-paused`, `not-stopping`, `already-stopping`, `starting`) carry `hidden` so they do not clutter the layout. When styling `.vsil-why` or `.vsil-note`, use `:not([hidden])` (see "[Styling parts and subscribing to write events](../gui-custom-screen.md#styling-parts-and-subscribing-to-write-events)" in `gui-custom-screen.md`). |
| Write events and status | `<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, `<vsil-write>`, and `<vsil-bus-gates>` dispatch bubbling `vsil-write-queued` and `vsil-write-result` custom events and set `data-write-status` (`idle`, `sending`, `queued`, `applied`, `not-applied`, `unknown`) for CSS styling (see `examples/gui_starter/style.css`). |

## Step 4: Serve the screen and verify it

If the server of step 1 is still running, do not start it again: reload the page in the browser (the server reads the files again at each request). To start a server, run:

```sh
vehicle-sil-gui --web my-screen simulation.yaml   # opens a browser (add --no-browser to only print the URL); Ctrl+C stops it
```

### Verify on the screen

The browser opens the "Engine speed" screen.

| Action | What the screen shows |
|---|---|
| Right after opening | The top line says `ready`. `Engine.engine.speed: -`, with a sentence that the variables are not available now (no run). |
| Click **Start** | The top line says `running` and the virtual time. `Engine.engine.speed: 1200 rpm` |
| Click **Stop** | The top line says `The run was stopped by a stop request without errors`. `Engine.engine.speed: 1200 rpm` and "the last value of the run that has ended" |
| Click **Start** again (rerun) | A new run starts on the same GUI server without restarting `vehicle-sil-gui`, and `Engine.engine.speed` becomes live again. |

### Verify without a browser (the API and Node.js)

First, verify with `curl` that the files are served. Set `URL` and `BASE` from the URL printed this time, as in step 1.

```sh
URL='<the URL that the server printed>'
BASE="${URL%%/#*}"
curl -s "$BASE/" | grep '<title>'
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' "$BASE/vsil/vehicle-sil-gui-elements.mjs"
```

```text
    <title>Engine speed</title>
200 text/javascript; charset=utf-8
```

Next, call the API. The API needs the token, and a `POST` also needs the `Origin` header. A token in a command argument is visible to other users of the same computer in the process list, so put the header in a file and pass the file. Start a run:

```sh
(umask 077; printf 'Authorization: Bearer %s\n' "${URL##*#token=}" > token.header)

# Start a run (save {instance, run_id} to target stop-session later)
RUN_JSON=$(curl -s -X POST -H @token.header -H "Origin: $BASE" -H 'Content-Type: application/json' \
  -d '{"file": "simulation.yaml", "disable": [], "start_paused": false}' \
  "$BASE/api/run")
echo "$RUN_JSON"
```

```text
{"instance": "0123456789abcdef", "run_id": "0123456789abcdef-1"}
```

Values arrive over WebSocket, so `curl` cannot read them. Read the value with Node.js (22 or later) and the same library as the screen.

Copy the `client/` directory (including `chunks/`) to the project directory (it is in `$TOOLS/client/` of the tools, and in `build/gui-client/` of the repository):

```sh
cp -r "$TOOLS/client" .
```

Save the following as `read-value.mjs` in the project directory (`connect()` extracts `#token=` from the printed URL, and `{ waitForSync: true }` waits for the initial WebSocket sync):

```js
// Read the value of a variable once with the same library as your screen, and print it (Node 22 or later).
import { connect, until } from './client/vehicle-sil-gui-client.mjs';

const client = await connect(process.env.VEHICLE_SIL_GUI_URL, { waitForSync: true });
const speed = client.variable('Engine.engine.speed');
// wait for a live value (`note` is a sentence when the value is not a live one)
const view = await until(speed, (v) => v.value !== null && v.note === null, { timeoutMs: 10_000 });
console.log(`Engine.engine.speed = ${view.text} ${view.unit}`);
client.close();
```

Run it there:

```sh
VEHICLE_SIL_GUI_URL="$URL" node read-value.mjs
```

```text
Engine.engine.speed = 1200 rpm
```

When you are done, stop the run by sending its `instance` and `run_id` to `POST /api/stop-session`, and delete the token file. `"force": false` stops the run in order; `"force": true` stops it without waiting.

```sh
STOP_BODY=$(node -e 'const r = JSON.parse(process.argv[1]); console.log(JSON.stringify({instance: r.instance, run_id: r.run_id, force: false}));' "$RUN_JSON")
curl -s -X POST -H @token.header -H "Origin: $BASE" -H 'Content-Type: application/json' \
  -d "$STOP_BODY" "$BASE/api/stop-session" > /dev/null
rm token.header
```

The answer (`{"instance": "...", "run_id": "..."}`) only says that the server received the stop request for that run. The run ends a few seconds later (`state` in the `session` of `GET $BASE/api/session` becomes `"ended"`). Then stop the GUI server with Ctrl+C.

When starting `vehicle-sil-gui` from a test script, pass `--no-browser --json`, read only the first stdout line for `{ url, port, pid }`, and stop it by sending `SIGTERM` to its process group (see [Start script in the prebuilt tools](../gui.md#start-script-in-the-prebuilt-tools)).

### Troubleshoot your screen

| Symptom | Cause | Fix |
|---|---|---|
| The value stays `-`, with a sentence that the variables are not available | No run has started, or the run has no Control Server. | Click **Start**. If the run has started, start the GUI server with a launcher that has a Control Server. |
| The part says `this variable is not in the current run` | The participant name or the variable name is not in this run. | Check the names as in step 2. |
| The screen shows nothing, and the browser console shows a CSP error | The page uses inline `<script>` or `onclick="..."`. | Put the script in a file, and register handlers with `addEventListener` or the `onclick` property. |
| A file returns 404 | Its extension is not served, its name starts with `.`, or it is a symbolic link. | See the table in "Files served with `--web`" in [gui-custom-screen.md](../gui-custom-screen.md#files-served-with---web). |
| A `POST` with `curl` is rejected with `forbidden-origin` | The `Origin` header is missing or differs from the server's own origin. | Add `-H "Origin: http://127.0.0.1:<port>"`. |
| The screen does not change after you edit a file | The browser shows the old page. | Reload the page. You do not need to restart the GUI server. |
| `cannot listen on 127.0.0.1:<port> (address already in use)` or `(permission denied or port already in use)`, and exit code 2 | You started a second GUI server with a `--port` already in use (the server always prints a locale-independent ASCII reason; on Windows with `SO_EXCLUSIVEADDRUSE`, port collisions or permission errors report `permission denied or port already in use`). | Stop the first server, or choose another `--port` (or leave `--port` out to pick a free port automatically). Without `--port`, a second server starts on another port with its own token and launcher: use the URL it prints. Automation wrappers can pass `--json` (which includes `pid` and `instance`) and should follow "[Start script in the prebuilt tools](../gui.md#start-script-in-the-prebuilt-tools)" for pipe handling and process-group termination. |

## Connect a network outside (optional)

A `can` or `ethernet` network of your configuration file can be connected to a real bus through the launcher's bridge (see [simulation-connect.md](../simulation-connect.md)). Two parts do it:

```html
<div role="group" aria-label="ETH_EXT">
  <vsil-connect network="ETH_EXT" network-kind="ethernet"></vsil-connect>
</div>
<vsil-outside></vsil-outside>
```

| Element | What it shows or does |
|---|---|
| `<vsil-connect network="...">` | Where the network is connected in the next run. Add `network-kind="ethernet"` to show the independent **Physical NIC** and **Virtual NIC** dropdowns, both initially **None**. CAN uses a single dropdown that starts at **SIL Kit only (not connected)**. It asks for the list of targets only when you open it, and the list is that of the PC where the GUI server runs, not of the PC of the browser. After you choose, it shows what the check says about that choice, in the launcher's words (for example, that the run then keeps real time). **Start** of `<vsil-run-controls>` starts with the choice. |
| `<vsil-outside>` | While the run goes, one row for each network that it connected: the link or the bus, the condition and the frame counts. Nothing when there is none. |

A run connected outside keeps real time, so pause and step cannot be used. To use them anyway, and only when what is connected there can take messages that do not come in real time, set the time policy from a script of your own: `owner.draft.update({ time_policy: 'free' })`.

A test bench can keep its choices in a [request file](../simulation-run.md#request-files---request). A script can read one into the choice of the next run, and save the choice as one; the GUI server writes no file:

Use trusted version 1 requests for the same configuration, with GUI-supported fields and scenarios under its directory. Place an empty `<div id="bench">` inside a persistent `<vsil-session id="connection">`, with the file input and save button outside the div. Choose a configuration relative to the GUI root. Prepare a complete replacement before displaying it. Save the effective request only. This excludes unfinished edits and staged step-0 writes.

```js
const connection = document.querySelector('#connection');
const bench = document.querySelector('#bench');
const config = 'bench/simulation.yaml';
const directory = config.slice(0, config.lastIndexOf('/') + 1);

function panel({ speed, ...patch }) {
  const next = document.createElement('vsil-session');
  next.client = connection.front;
  next.file = config;
  next.speedPreference.setPreferred(speed ?? null);
  next.draft.update(patch);
  for (const network of Object.keys(patch.connect ?? {})) {
    const choice = document.createElement('vsil-connect');
    choice.setAttribute('network', network);
    next.append(choice);
  }
  for (const name of ['vsil-scenario-select', 'vsil-run-controls', 'vsil-time-controls']) {
    next.append(document.createElement(name));
  }
  return next;
}
bench.replaceChildren(panel({}));

document.querySelector('#request').addEventListener('change', async (event) => {
  const input = event.target;
  const file = input.files[0];
  if (!file) return;
  const owner = bench.firstElementChild;
  const draft = owner.draft;
  const before = draft.get();
  const preference = owner.speedPreference;
  const preferred = preference.get().preferred;
  const { vehicle_sil_run_request, $schema, ...patch } = JSON.parse(await file.text());
  if (file !== input.files[0] || owner !== bench.firstElementChild || !owner.isConnected ||
      owner.front !== connection.front || preference !== owner.speedPreference ||
      preference.get().preferred !== preferred || draft !== owner.draft ||
      draft.get().revision !== before.revision || before.file !== config) {
    throw new Error('Launch settings changed during import');
  }
  if (vehicle_sil_run_request !== 1) throw new Error('Unsupported request version');
  if (patch.scenario) patch.scenario = directory + patch.scenario;
  bench.replaceChildren(panel(patch));
});

document.querySelector('#save').addEventListener('click', () => {
  const plan = bench.firstElementChild.draft.get().startRequest;
  if (!plan || plan.file !== config) throw new Error('Check launch choices first');
  const request = { vehicle_sil_run_request: 1, ...plan.intent };
  if (request.scenario) {
    if (!request.scenario.startsWith(directory)) throw new Error('Unexpected scenario directory');
    request.scenario = request.scenario.slice(directory.length);
  }
  const text = JSON.stringify(request, null, 2);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  link.download = 'request.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 0);
});
```

- `<vsil-connect>` shows a target read from a file as written. The GUI server takes a target only from its last list of that network, so open the choice before you start: a target that the list does not offer goes back to SIL Kit only, with a line under the choice that says which and why. Without a list, the start is refused with `target-not-listed`.
- `scenario` of a request file is a path from the directory of the configuration file; the GUI server takes the path from its list of scenarios instead (`<vsil-scenario-select>` writes it).

## Minimal script-only screen (without `gui_starter` or `<vsil-*>`)

If you prefer plain HTML and JavaScript without copying `gui_starter` or using `<vsil-*>` elements, put your script in a separate file (such as `web/app.js`) and load it with `<script type="module" src="app.js"></script>`. Because the GUI server enforces `script-src 'self'`, inline `<script>` blocks and inline event attributes (`onclick="..."`) are blocked.

Write `web/app.js` using `/vsil/vehicle-sil-gui-client.mjs`:

```js
import { connect, watch } from '/vsil/vehicle-sil-gui-client.mjs';

const client = await connect();

watch([client.status, client.controls], (status, controls) => {
  document.querySelector('#status').textContent = `${status.run} (${status.link})`;
  document.querySelector('#start').disabled = !controls.start.ok;
});

document.querySelector('#start').addEventListener('click', () => {
  client.run.start().catch(() => undefined);
});

watch(client.variable('Engine.engine.speed'), (view) => {
  const text = view.current_value ?? '—';
  document.querySelector('#speed').textContent =
    view.current_value !== null && view.unit ? `${text} ${view.unit}` : String(text);
});
```

Serve `web/` alongside your configuration file:

```sh
vehicle-sil-gui --web web simulation.yaml
```

For a complete runnable custom HTML/CSS screen without `<vsil-*>` showing `view.current_value`, `bindActionButton`, `bindNumberInput`, ordinary input (`bindRange(input, { manual })` + shared `ManualInputs` `step`/`resume`), explicit immediate send (`enqueue`/`applied`), momentary press-and-hold, and `createWaveforms`, see [examples/gui_custom](../../examples/gui_custom/README.md). For momentary controls (`true -> false`) and handling `paused` vs `running` states, see [Recipe 6 in `gui/client/README.md`](../../gui/client/README.md#6-momentary-ui-buttons-true---false-and-paused-vs-running).

## What to read next

- Add a display, a button or a rule of your own with a script: `main.js` of the template, and "The front door (`connect()`)" in [gui/client/README.md](../../gui/client/README.md#the-front-door-connect). The script uses the same connection as the parts.
- Build with TypeScript and a framework (React, Vue, Angular and others; the parts are custom elements, so any template can contain them): "A project with a framework" in [examples/gui_starter/README.md](../../examples/gui_starter/README.md#a-project-with-a-framework) (it has a whole run through the front door and an Angular signal)
- Show the timeline of a scenario run on your screen (one script and one tag, in any framework), or open any existing `.timeline.json` file at `/timeline/` on the running GUI server: "Putting a timeline on your own screen" in [gui-custom-screen.md](../gui-custom-screen.md#putting-a-timeline-on-your-own-screen)
- Query live or retained CAN and J1939 history from your screen via `createCanQueryController()` (`@vehicle-sil/gui-client/can`) or `getLowClient(front).queryCanFrames()` / `queryCanJ1939Messages()` (`@vehicle-sil/gui-client/low`): [Recipe 7 in `gui/client/README.md`](../../gui/client/README.md#7-query-live-or-retained-can-and-j1939-history-createcanquerycontroller-getlowclient)
- Look up the served files, the CSP, the development server and the rules to follow: "Reference for your own screen" in [gui-custom-screen.md](../gui-custom-screen.md#reference-for-your-own-screen)
- Keep the sample screens and add a part to them: "Custom panels" in [gui-screens.md](../gui-screens.md#custom-panels)
