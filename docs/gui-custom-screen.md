# Building your own screen for the browser GUI

[日本語](ja/gui-custom-screen.md)

Reference for building custom screens served with `--web`, custom panels, and tools that drive the GUI server without a screen. For starting and configuring the GUI server, time control, scenarios, and ECU variables, see [gui.md](gui.md); for the built-in sample screens, see [gui-screens.md](gui-screens.md).

## Build your own screen

There are 3 ways to add your own code to the GUI. They differ in what stays of the sample screens and in what your code gets.

| Way | When to use it | What you write | What your code gets | The sample screens | Where to start |
|---|---|---|---|---|---|
| Custom panel | You add a part for your ECU to the sample screens, for example when several teams each bring parts for their own ECUs. | An ES module that defines a custom element, in `panels/` next to the configuration file and listed in the dashboard file. | The properties `front` (a connected `Front`), `options` and `variables` of its dashboard item (`DashboardPanelProps`). | They stay, and the panel appears on the Variables screen. | "[Custom panels](gui-screens.md#custom-panels)" |
| Your own screen (`--web`) | You replace the whole screen with one of your own. | Static files: HTML with the parts of the client library, a script if you need one, in any framework. | The whole page, opened from the GUI server's origin with the token in its URL. | They are replaced: the Run screen, time control and the Variables screen are gone unless your screen has them. | The guide [Build your own screen for the browser GUI](howto/gui-screen.md) |
| A tool without a screen | You drive tests or record from a program. | A program that uses the client library or the server API. | The URL that the server printed, with the token (pass it in an environment variable). | They stay, and the tool uses the same GUI server alongside them. | "[Use from tools without a screen](#use-from-tools-without-a-screen)" |

- `--web` takes one directory, and the GUI server then serves it instead of the sample screens. A second GUI server starts a launcher of its own, so it cannot show the run of the first one. To have the sample screens and your own screen on the same run, start one GUI server without `--web` and serve your screen from a development server with `--dev-origin` (see "[Use a development server](#use-a-development-server)").
- Panels are a feature of the sample screens: your own screen served with `--web` does not get them automatically.
- Your own screen opens from the same origin as the GUI server, so the server's security checks (token, `Host`, `Origin`, CSP) apply to it unchanged.

For your own screen, use as many of these 3 layers as you need. Each layer keeps what the one before wrote:

| Layer | You write | What you get | Where to start |
|---|---|---|---|
| Parts only (`<vsil-*>`) | HTML and CSS: elements such as `<vsil-run-controls>` inside `<vsil-session>`, `<vsil-slider variable="Engine.engine.throttle">` and `<vsil-value>` | Start and stop, time control, status, values, sliders, buttons that write, the scenario of the next run and its result, and the timeline of the run. No script and no build | The guide [Build your own screen for the browser GUI](howto/gui-screen.md) and [examples/gui_starter](../examples/gui_starter/README.md) (`tools/current/gui_starter/` in prebuilt tools) |
| Custom HTML/CSS + script | Plain HTML/CSS without `<vsil-*>`, or a script alongside parts using `connect()` / `createFront()`, `view.current_value`, `bindActionButton`, `bindNumberInput`, `bindRange(input, { manual })`, `ManualInputs`, `enqueue`, momentary, and `createWaveforms` | Complete control over layout and widgets while reusing SDK ordering, paused batching, and pinning | [examples/gui_custom](../examples/gui_custom/README.md) (in the repository / matching release tag, not bundled in `tools/current/`), `examples/gui_starter/main.js`, and "[Choosing standard Web Components vs custom HTML/CSS](../gui/client/README.md#choosing-standard-web-components-vs-custom-htmlcss)" in `gui/client/README.md` |
| A project with a framework | A project with a build, and the library package (`.tgz`) | The same parts and library in the templates of React, Vue, Svelte, Angular and others (the parts are custom elements) | "A project with a framework" in [examples/gui_starter/README.md](../examples/gui_starter/README.md#a-project-with-a-framework) (the package, a whole run through the front door, an Angular signal) |

The parts and the library come from the GUI server (`/vsil/`) in the first 2 layers, so there is nothing to copy; a project with a framework uses the package. The sample screens' own widgets (the Angular app in `gui/web`) are not offered for reuse: use the parts.

For the files that are served, CSP, the token, development servers and the rules that the library does not enforce for you, see "[Reference for your own screen](#reference-for-your-own-screen)".


## Reference for your own screen

The rules that apply to your own screen served with `--web`. For the steps to build one, see the guide [Build your own screen for the browser GUI](howto/gui-screen.md).

| To find | See |
|---|---|
| Getting the library file or package | "[Get the library](#get-the-library)" |
| Which files are served and which are not | "[Files served with `--web`](#files-served-with---web)" |
| Loading the library and the parts from the server | "[Files served under `vsil/`](#files-served-under-vsil)" |
| What a screen cannot use (inline scripts, CDNs and others) | "[CSP restrictions](#csp-restrictions)" |
| Handling the token | "[Receiving the token](#receiving-the-token)" |
| Working with a development server such as Vite | "[Use a development server](#use-a-development-server)" |
| The parts (the elements to put in HTML), and what they promise | "Parts (custom elements)" in [gui/client/README.md](../gui/client/README.md#parts-custom-elements) |
| Building a widget the parts do not have | "[Build a variable widget](#build-a-variable-widget)" |
| Reading a key of the launcher's results that the library's types do not name | "[Read the launcher's results](#read-the-launchers-results)" |
| Rules that the library does not enforce for you | "[Rules for building a screen](#rules-for-building-a-screen)" |
| Using the API without a screen | "[Use from tools without a screen](#use-from-tools-without-a-screen)" |
| Opening an existing local timeline file in the browser | Open `/timeline/` on the running GUI server (`--web` included) and use **Open a file** (see "[Putting a timeline on your own screen](#putting-a-timeline-on-your-own-screen)") |
| Querying live or retained CAN and J1939 history via the SDK | `createCanQueryController()` (`@vehicle-sil/gui-client/can`) and `getLowClient(front).queryCanFrames()` / `queryCanJ1939Messages()` (`@vehicle-sil/gui-client/low`) (see [Recipe 7 in `gui/client/README.md`](../gui/client/README.md#7-query-live-or-retained-can-and-j1939-history-createcanquerycontroller-getlowclient)) |
| Control `reason.code`, `caution.code`, and `--time-policy` | "[Control reason codes, caution codes, and `--time-policy`](#control-reason-codes-caution-codes-and---time-policy)" |
| Sharing `ManualInputs` across inputs, Step, and Resume (including Angular service) | "[Share manual edits within one screen](../gui/client/README.md#share-manual-edits-within-one-screen)" and "[Angular](../gui/client/README.md#angular)" in `gui/client/README.md` |
| Upgrading to `0.16.0`, `sample-provenance-v1`, `view.current_value`, and key custom-screen APIs | "[Upgrading to `0.16.0` and key custom-screen APIs](#upgrading-to-0160-and-key-custom-screen-apis)" |
| Migrating existing v0.12.0 code to v0.13.0 | "[Migrating from v0.12.0](../gui/client/README.md#migrating-from-v0120)" in `gui/client/README.md` |

### Get the library

| Form | Location in the prebuilt tools | Command to build it in the repository (run in `gui/web`) |
|---|---|---|
| Common-chunk ES modules (`vehicle-sil-gui-client.mjs`, the other public entrypoints, and `chunks/`) | `client/` | `npm run build:client` (creates them in `build/gui-client/`) |
| The parts (`vehicle-sil-gui-elements.mjs`, which shares the chunks with the entrypoints above) | `client/` | `npm run build:client` (creates `build/gui-client/vehicle-sil-gui-elements.mjs`) |
| npm package (`vehicle-sil-gui-client-<version>.tgz`) | `client/` (the releases page and the npm registry have the same file) | `npm run pack:client` (creates `build/gui-client/vehicle-sil-gui-client-<version>.tgz`) |

- **From the GUI server**: the server serves the public entrypoints (such as `/vsil/vehicle-sil-gui-client.mjs` and `/vsil/vehicle-sil-gui-elements.mjs`) and their shared chunks under `/vsil/chunks/`, so a screen without a build imports from `/vsil/` and needs no manual file copying (`<script type="module" src="/vsil/vehicle-sil-gui-elements.mjs">`, `import { connect } from '/vsil/vehicle-sil-gui-client.mjs'`). Load everything from `/vsil/` or everything from one copy of `client/`, never a mix: each location has its own module graph, so a second copy of the library makes a second connection. See "[Files served under `vsil/`](#files-served-under-vsil)".
- **`client/` directory**: for a tool that runs outside a page (Node 22 or later), or a screen that is not served by the GUI server. Copy the entire `client/` folder as a unit, keeping its relative layout including the `chunks/` subdirectory of shared ESM chunks, next to your script or HTML and import `./client/vehicle-sil-gui-client.mjs` with a relative path. Copying a single entrypoint `.mjs` file alone does not work, because it imports the shared chunks relatively.
- **Package**: run `npm install @vehicle-sil/gui-client@<version>` in your project, with the version of your GUI server, then import it as `@vehicle-sil/gui-client`. `npm install <that .tgz>` and `npm install <its URL>` also work. On the npm registry, the dist-tag `latest` is the newest release and `next` the newest pre-release (after a release, `next` is older than `latest`: install a version by its number); both are the file that the release carries.
  - It contains the common-chunk ESM entrypoints (`dist/vehicle-sil-gui-{client,ui,can,low,protocol,elements,panel}.mjs`, `dist/vite.mjs`, `dist/chunks/chunk-*.mjs`, `dist/empty.mjs`, `dist/vehicle-sil-elements.css`, `dist/panel.d.ts`), the types (`types/`, including type-only `./react`, `./vue`, and `./svelte` framework adapters), `<vehicle-sil-timeline>` (`timeline/`), a `package.json` with the `exports` map, the README and the LICENSE, and has no dependencies. Its version is the same as the GUI server's.
  - Its types use the browser types (`DOM` in `lib`: `WebSocket` and others).
  - Before it finishes, `npm run pack:client` installs the package it built, imports it from Node, and type-checks the TypeScript examples with both `nodenext` and `bundler` module resolution (`npm run verify:consumers` further checks the real `.tgz` across Vanilla TS, Angular, React 18/19, Vue 3, and Svelte 5).
  - `--out <dir>` changes the output location and `--version <version>` the version (`node gui/client/pack.mjs --help`).
- The full low-level public API is listed in "[Public API](gui-client-low-level.md#public-api)" in `docs/gui-client-low-level.md`.

### Upgrading to `0.16.0` and key custom-screen APIs

- **Keep versions aligned (`0.16.0`)**: when upgrading to `0.16.0` (from `0.15.0` or `0.16.0` pre-releases), update the GUI server (`vehicle-sil-gui`), launcher (`vehicle_sil_launch`), and client (`@vehicle-sil/gui-client@0.16.0`, or the entire `client/` folder including `chunks/`) together so they stay on the same distribution version.
- **`sample-provenance-v1` capability (protocol stays `7`)**: the GUI protocol version remains `7`, while `view.current_value` requires the `sample-provenance-v1` capability advertised by matching `0.15.0`+ server/launcher builds (without it, `view.current_value` stays `null` rather than guessing from stale readings).
- **Live value vs history vs input sync**: drive live meters and gauges directly from `view.current_value` (preserving `0`, `false`, and valid paused values while clearing text, unit, gauge fill/needle, and `aria-valuenow` on `null`); keep `view.value` strictly for last-known historical display and `view.display_value` strictly for input synchronization. See "[One variable (`client.variable(ref)`)](../gui/client/README.md#one-variable-clientvariableref)" in `gui/client/README.md`.
- **Key custom-screen API pointers**:
  - Paused staging diagnostics & discard: `manual.pendingTarget(ref)`, `manual.discardPending()`, and `manual.queuedFailure.timeOutcome` (see "[Share manual edits within one screen](../gui/client/README.md#share-manual-edits-within-one-screen)" in `gui/client/README.md`).
  - Individual ECU Start/Stop: `createPeerControlView(front)` (`@vehicle-sil/gui-client/ui`, optional shared `tracker` or internally owned `PeerOpTracker`, with `executeAction()`, `clearProblem()`, and gesture-pinned `bindButton(button, { peer, startOptions?, isValid?, onResult?, onError?, signal?, root? })`) paired with `front.run.startPeer` / `stopPeer` (see "[Reusable view helpers, panels, and timeline analysis](../gui/client/README.md#reusable-view-helpers-panels-and-timeline-analysis)" and "[React 18 and 19](../gui/client/README.md#react-18-and-19)" in `gui/client/README.md`). In React, bind buttons inside a dedicated button component + `useEffect` (or a stable cached ref callback)—never with an inline per-render callback ref (`ref={bindPeerRef(peer)}`), which unbinds mid-press and drops clicks.
  - Non-interpolating live waveforms (`createWaveforms` + `toWaveformSegments`): `createWaveforms()` (`@vehicle-sil/gui-client/ui`) emits `HistoryPoint[]` where continuity breaks appear on the point (`gapBefore?: true`, `gapKind?: WaveformGapKind`, with `WaveformGapKind = 'peer-change' | 'peer-disconnected' | 'resync' | 'unavailable'`). Pass `points` to `toWaveformSegments(points, { fromMs?, toMs?, booleanAsNumber? }?)` (`@vehicle-sil/gui-client/ui`), which returns `WaveformSegment[]` where `WaveformSegment.gapBefore?: WaveformGapKind` sits on the **segment** (carrying a break across skipped `null`/non-finite/excluded-boolean points, while standalone `null` splits leave `segment.gapBefore` omitted). Even when a restarted ECU resumes at the exact same value (for example `20` before stop and `20` after restart with `gapBefore: true, gapKind: 'peer-change'`), `toWaveformSegments()` splits the history into two disjoint segments instead of drawing a bridge line (see "[Live waveforms, variable editing, scenario helpers, and panels](gui-client-low-level.md#live-waveforms-variable-editing-scenario-helpers-and-panels)" in `docs/gui-client-low-level.md`).
  - Per-bus gate 3-category distinction & button binding (`createBusGates`): do not conflate SDK `BusGateMode` (`'connected' | 'rx-cut' | 'tx-cut' | 'disconnected' | 'unknown'`) with standard Angular GUI status labels. When parent `ecu.connected === false`, `row.state.overriddenByEcu` is `true` (effective TX/RX are `false`), the standard Angular GUI shows status `'ecu-disconnected'` ("ECU disconnected"), and `row.state.mode` keeps the underlying per-bus mode intact; when the ECU Control link disconnects, `row.block === 'peer-disconnected'` (distinct from `state.overriddenByEcu`). Use `busGates.bindButton(button, { peer, network, mode, isValid?, onError?, signal?, root? })` for gesture-pinned custom-screen mode buttons (re-binding the same button replaces the prior binding automatically, and `busGates.close()` unbinds all buttons).
  - Custom HTML/CSS widgets, waveforms, CAN export, and mid-run reload recovery: `bindActionButton`, `bindNumberInput`, `copyPublicCanFrame`, non-interpolating `createWaveforms` segments (`toWaveformSegments`), and active-run reload recovery via `front.controls` / `front.status` / `front.variable()` / `ManualInputs` in [examples/gui_custom/README.md](../examples/gui_custom/README.md) and "[Reusable view helpers, panels, and timeline analysis](../gui/client/README.md#reusable-view-helpers-panels-and-timeline-analysis)" in `gui/client/README.md`.

### Files served with `--web`

`--web` takes the build output directory of your screen (for an Angular build, the folder `dist/<project>/browser`; other tools name it differently). Without `--web`, the server serves the sample screens.

| Directory given | What happens |
|---|---|
| Has no `index.html` (a file that is not a symbolic link) | The server says what to pass and exits with exit code 2. |
| Has `package.json` or `node_modules` (the project itself, not its build output) | The same: exit code 2. |

**Trust**: screen files can be read without the token (a browser cannot add the token when it loads pages and scripts). Other processes on the same computer can read them too, so do not put secrets in the build output. Do not give `--web` a place that others can write to (a shared directory, somewhere under `/tmp` and so on): a script placed there runs as your screen, with the token. With `--allow-command-changes`, your screen's code (and anything that gets into it) can run any command as you, because it can save a configuration file whose commands change (see "[Security](gui.md#security)").

**Files served**: only files inside that directory are served, and their type is decided by the extension.

| What | What happens |
|---|---|
| Files with the extension `.html`, `.js`, `.mjs`, `.css`, `.json`, `.map`, `.webmanifest`, `.txt`, `.svg`, `.ico`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.woff`, `.woff2`, `.ttf` or `.otf` | Served. |
| Other extensions, `..` and absolute paths, names that start with `.` (hidden files, and anything in hidden directories) | Not served: 404. |
| Symbolic links (also those pointing inside the directory) and junctions, other names of the same file (Windows short names and others) | Not served: 404. |
| Files larger than 64 MiB | A 404 that says so, plus one line on stderr (split the file in the build, or leave out source maps). |
| Compressed files next to them (`.gz`, `.br`) | Not used. |

After opening a file, the server checks again that it is the same file it checked (a file swapped for a link after the check is not read).

**Paths without an extension**: paths such as `/settings/foo` are for the screen's routing (a single-page screen).

| Request | Response |
|---|---|
| The browser loads a page (address entered, link, reload) | `index.html`. |
| A request that is not a page load (`fetch` and others) | 404 (so that an API URL built under a screen path by mistake does not return a page instead of JSON). |
| A path with an extension, and no such file | 404. |

- Whether a request is a page load is decided by `Sec-Fetch-Mode: navigate`, or, for browsers that do not send it, by `text/html` in `Accept`.
- Files without an extension are not served, even if they exist.
- `api/`, `ws`, `panels/`, `timeline/`, `vsil/`, and `can-exports/` directly under the root are the server's own built-in routes, so screen paths cannot use them (and these built-in routes remain available when serving a custom screen with `--web`, including `/timeline/` for opening any existing local `.timeline.json` file).

**Cache and Service Workers**: screen files get `Cache-Control: no-cache` (the browser revalidates every time, so after a rebuild, reloading the page shows the new files). Service Workers cannot be registered (requests with `Service-Worker: script` get 404). A registered Service Worker would keep showing an old screen even from a server started later on the same port, and that screen would receive the new token.

**`baseUrl`**: set the client's `baseUrl` to the server root (`createClient({ baseUrl: new URL('/', location.href).href, ... })`). On a page without `<base href="/">`, `document.baseURI` is the current screen path (such as `/settings/foo`), and the API URL would become `/settings/api/app` (the sample screens have `<base href="/">`, so they use `document.baseURI`).

### Files served under `vsil/`

The server serves the client library and the parts to a screen of your own, with the sample screens' headers and without the token (they are public library code, as the timeline page). `vsil/` is the server's, also when your `--web` directory has a `vsil/` of its own: that one is not served.

| Request | Response |
|---|---|
| `GET /vsil/vehicle-sil-gui-client.mjs` | The high-level root client library (`text/javascript`). |
| `GET /vsil/vehicle-sil-gui-{ui,can,low,protocol,panel}.mjs` | Additional public entrypoints (`ui`, `can`, `low`, `protocol`, `panel`) sharing common ESM chunks under `/vsil/chunks/`. |
| `GET /vsil/vehicle-sil-gui-elements.mjs` | The `<vsil-*>` custom elements, sharing common ESM chunks with the client entrypoints above. |
| `GET /vsil/vehicle-sil-elements.css` | Optional zero-build baseline stylesheet for `<vsil-*>` elements (`text/css`; `[hidden]`, `.tabnum`, caution/error states, `forced-colors`). |
| `GET /vsil/panel.d.ts` | Standalone TypeScript declaration file (`text/plain`) for zero-build custom panels using `definePanel` / `PanelVariableHandle`. |
| Any other name under `vsil/` (other files of the directory, another letter case, `..` and encoded paths) | 404. Only the allowlisted static names above and manifest-registered `chunks/chunk-*.mjs` files are served, and no path is built from the request. |
| The files are not built (in the repository, `build/gui-client/`) | 404 that names the two core entrypoint files (`vehicle-sil-gui-client.mjs` and `vehicle-sil-gui-elements.mjs`) and says what to run (`npm ci && npm run build:client` in `gui/web` of the repository; unpack the tools archive again). The server looks again at each request, so a build made after it started is found. At the first such request it also writes the same on stderr, with the two places it looked. The tools archive has the files inside the GUI. |

### CSP restrictions

Your own screen gets the same security checks as the sample screens (see "[Security](gui.md#security)"). The API and WebSocket do not answer without the token, `Host` and `Origin` are checked, and requests from other origins (CORS) get no answer. Screen files carry this CSP:

```text
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'
```

| What | Allowed | Not allowed |
|---|---|---|
| Scripts | Loaded from files | Inline `<script>`, attributes such as `onclick="..."`, `eval` and `new Function` |
| Other locations (CDNs and others) | None | Loading scripts, styles, fonts and images, and connecting |
| Styles | Files, `<style>`, the `style` attribute | None |
| Images | Same origin and `data:` URLs | `blob:` URLs |
| Fonts | Same origin | `data:` fonts |
| Other | None | WebAssembly, Workers from `blob:` URLs, form submission, frames, Service Workers |

- Approaches that build templates at runtime (Vue builds that compile templates at runtime, for example) do not work; compile at build time.
- A `<form>` works if its `submit` handler calls `preventDefault()` (nothing is sent to a URL). It is the simple way to send a field on Enter: the browser does not submit on the Enter that confirms an input-method (IME) conversion, which a `keydown` handler for Enter would take as a send unless it checks `isComposing`.
- **External CDNs**: install packages with npm and bundle them into your `--web` build output instead of loading from a CDN (external origins are blocked by `default-src 'self'`).
- **Local fonts (`font-src 'self'`)**: `data:` font URIs and external font hosts (such as Google Fonts) are blocked. Ship `.woff2`, `.woff`, `.ttf`, or `.otf` as separate static files in your `--web` directory (for Vite, set `build: { assetsInlineLimit: 0 }` or prevent font files from being inlined into CSS as `data:` URLs).
- **Local images (`img-src 'self' data:`)**: same-origin image files (`.svg`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.ico`) and `data:` URLs are allowed, while `blob:` URLs for `<img>` and external image hosts are blocked. Use static assets or `data:` URLs instead of `URL.createObjectURL` for rendered images (using `URL.createObjectURL` solely on `<a download>` for exporting JSON/YAML files still works).
- **Inline styles (`style-src 'self' 'unsafe-inline'`)**: `<style>` tags and `style="..."` attributes are permitted (supporting Angular/Vue/Svelte component styles and CSS-in-JS runtime styles), while `script-src 'self'` still blocks inline `<script>` tags and HTML event attributes such as `onclick="..."`.
- The screen cannot be put in a frame (neither inside another page nor in an `<iframe>` of your own screen; every response carries `X-Frame-Options: DENY` and `frame-ancestors 'none'`).
- There is no way to change the CSP. If your screen cannot work within these limits, open an issue that says what you need.

### Receiving the token

| Stage | What happens |
|---|---|
| Server start | The token, created on every start, is appended after `#` in the printed URL (`http://127.0.0.1:<port>/#token=<token>`). |
| The screen's first code | `takeToken(window)` reads `#token=` from the URL, removes it from the URL at once, stores it in the tab's sessionStorage (key `TOKEN_STORAGE_KEY`), and returns it. |
| Reload | `takeToken(window)` returns the token from sessionStorage. |
| Creating the client | Pass the token to `createClient({ token })`; the library sends it as `Authorization: Bearer` for the API and in the first message for the WebSocket. |
| Token rejected (the server was restarted, for example) | `client.session.rejected` becomes true (WebSocket), and HTTP requests are rejected with an `HttpError` of status 401. |

- The part of a URL after `#` is not sent to the server and does not appear in access logs.
- `history.replaceState` removes it from the URL, and it also disappears from the tab's back and forward history. The browser's browsing history may still keep the URL you opened.
- If neither the URL nor sessionStorage has a token, `takeToken` returns `null`, so the screen tells the user to open the URL the server printed.
- When the screen's router rewrites the URL, `#token=` is lost, so call `takeToken` before routing starts.
- Do not put the token in a URL query, in logs or on the screen.
- If the token is rejected, open the screen again from the new URL the server printed. Pasting a new `#token=...` URL into an already-open tab on the same port only changes the URL fragment without reloading, so open it in a new tab or reload the page after pasting.

### Use a development server

While you build a screen, serve it from your own development server (Vite or similar, which updates the screen when you save) and forward only the API (`api/` and `ws`) to the GUI server. With `--dev-origin`, the GUI server also accepts requests from the development server (the development server's `Host` and `Origin`). Make the development server listen on `127.0.0.1` (`--dev-origin` accepts only the form `http://127.0.0.1:<port>`).

```js
// vite.config.js — forwards /api, /ws (ws: true), /vsil, /timeline, /panels, and /can-exports
import { vehicleSilViteProxy } from '@vehicle-sil/gui-client/vite';

export default {
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: vehicleSilViteProxy('http://127.0.0.1:8765'), // --port of the GUI server
  },
};
```

```sh
uv run vehicle-sil-gui --port 8765 --dev-origin http://127.0.0.1:5173 simulation.yaml
```

The command above is the form for the repository. With the prebuilt tools, leave out `uv run`: `vehicle-sil-gui --port 8765 ...`.

> [!IMPORTANT]
> **Open `dev_url` (with `#token=...`), not `url`:** With `--dev-origin`, the GUI server outputs two URLs—`dev_url` on stderr (`http://127.0.0.1:5173/#token=...`, `"dev_url"` in `--json`) and `url` on stdout (`http://127.0.0.1:8765/#token=...`, `"url"` in `--json`). You **must open `dev_url` including `#token=...`** in the browser for the development-server page to connect and authenticate (unless `--no-auth` is passed); opening `url` shows the GUI server's own screen instead, and opening `http://127.0.0.1:5173/` without `#token=...` fails token authentication because tokens are stored per origin.

- The GUI server prints the URL through the development server (`http://127.0.0.1:5173/#token=...`) to stderr (`dev_url` with `--json`) and opens it in the browser.
- The GUI server still serves its own screens at the URL on stdout (`url` with `--json`): the sample screens, or the screen of `--web`. So you can keep the sample screens open beside your screen under development, on the same run: paste that URL, with its `#token=...`, into another tab (a tab keeps the token per origin, so each page needs its own URL).
- During local development where you restart the GUI server often, you can add `--no-auth` so the browser does not have to re-open a new `#token=...` URL on every restart (`127.0.0.1`, `Host`, `Origin`, no-CORS and `--root` checks still apply, but any local process on the machine can call the API; see "[Security](gui.md#security)").
- If another program (including one of another user on the same computer) listens on the development server's port before the development server does, that page receives the token. Start the GUI server only after the development server has started listening with `strictPort`, and check that the page that opened is your own development server's.
- Pages served by the development server do not get the GUI server's CSP. To catch CSP violations early without breaking Vite HMR, add a report-only header in `server.headers` of `vite.config.js`, and still do a final check built with `--web`:

```js
headers: {
  'Content-Security-Policy-Report-Only':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'",
},
```

- When building a custom screen with Vite, prefer `createFront()` (no top-level `await`) or set `build: { target: 'es2022' }` (or ES2022+) in `vite.config.js` if your entrypoint uses top-level `await connect()`.
- Developing the sample screens (`ng serve`) works the same way (`gui/web/proxy.conf.mjs`).

### Build a variable widget

The logic of a widget that shows and writes one variable, such as a slider, a switch or a lamp, is in the library's `client.variables.bind(ref, options)`. It does not depend on any framework, so a widget on your own screen only draws the returned `state` (a `Readable`) and calls `write(value)`.

| Field of `state` | Contents | Values to compare in code |
|---|---|---|
| `info`, `reading` | The variable definition, and the last value (with the time it belongs to) | None |
| `condition` | The value condition | `condition.kind`: `unavailable`, `missing`, `waiting`, `live`, `paused`, `stale`, `ended` |
| `block` | Why it cannot be written now (`null` if it can) | `read-only`, `disconnected`, `ended`, `not-ready`, `missing`, `peer-disconnected`, `launcher` (the launcher does not take a write, or has not said yet that it does; its reason is in `launcherReason`), `parameter`, `no-range`, `no-value` |
| `writeStatus`, `pending` | The status of the last write, and the value sent and waiting for its result | `writeStatus.kind`: `idle`, `sending`, `queued`, `applied` and others |

The meanings of `condition.kind` are below. For the meanings of the values of `block` and `writeStatus` and the detailed rules, see "Build widgets (`bind`)" in [docs/gui-client-low-level.md](gui-client-low-level.md#build-widgets-bind).

| `condition.kind` | Meaning |
|---|---|
| `unavailable` | The variable feature is not available (not running, for example) |
| `missing` | A variable this run does not have |
| `waiting` | No value yet |
| `live` | A value while the simulation runs |
| `paused` | A value at the paused time |
| `stale` | A stale value (with a reason) |
| `ended` | The last value of a run that ended |

- Writes are combined into one per variable and per run. However many places `bind` the same variable, nothing is sent twice, and every place sees the same state.
- Of the values that come before the server has received the previous write, only the last is kept and sent afterward.
- A write that got no answer is never resent automatically.
- For a chart of a variable over time, create it with `{ history: 600 }`: `history()` returns the points (`sampleMs`, `value`), oldest first, and you draw them with the chart code of your choice. The library keeps the points; the limits are in "History" in [docs/gui-client-low-level.md](gui-client-low-level.md#history). No part draws a chart of live values; `<vsil-timeline>` shows the values of a run's scenario after the run.
- On a screen with many widgets, create them with `{ visible: false }` and call `setVisible()`, so that only the visible widgets receive values.
- The parts `<vsil-value>`, `<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, and `<vsil-write>` cover the common widgets, and are built on this API (`gui/client/src/elements/variable-parts.ts` is the working model). Use `bind` for a custom widget the parts do not have (such as a live chart or a multi-variable widget). The widgets of the sample screens (Angular) also use it, turned into signals (see "[Add a widget](gui-screens.md#add-a-widget)").
- On high-level `Front` screens, bind continuous `<input type="range">` sliders with `front.variable(ref).bindRange(input, { manual })` paired with a single `front.createManualInputs()` scope per control panel. It locks `min`/`max`/`step`/`value` mid-drag, pins run/peer identity across gestures, and avoids double-sending on trailing `change` events.

### Styling parts and subscribing to write events

`<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, `<vsil-write>`, and `<vsil-bus-gates>` emit bubbling, composed custom events (`vsil-write-queued` and `vsil-write-result`) and update `data-write-status` (`idle`, `sending`, `queued`, `applied`, `not-applied`, `unknown`) so your page can log write outcomes, show toasts, or style pending and failed writes without replacing the parts:

```js
// Subscribe directly on a part or on a parent container (both events bubble and are composed).
const panel = document.querySelector('#controls-panel');
panel.addEventListener('vsil-write-queued', (event) => {
  const { seq, peer, name, value } = event.detail; // WriteQueuedInfo
  console.log(`Queued #${seq}: ${peer}.${name} = ${value}`);
});
panel.addEventListener('vsil-write-result', (event) => {
  const outcome = event.detail; // WriteOutcome (WriteSuccess | WriteFailure)
  if (outcome.ok) {
    console.log(`Applied #${outcome.seq} at ${outcome.applied_at_ms} ms (late=${outcome.late})`);
  } else {
    console.error(`Write failed (${outcome.error.code}): ${outcome.error.message}`);
  }
});
```

Control and variable parts render reason text in `<small class="vsil-why">` and `<small class="vsil-note">` linked via `aria-describedby`. Empty descriptions and self-evident `QUIET` codes (`not-running`, `offline`, `connecting`, `already-running`, `paused`, `not-paused`, `not-stopping`, `already-stopping`, `starting`, plus `already` on `<vsil-write>`) carry the HTML `hidden` attribute so screen readers still announce them while visual layout stays uncluttered. Always pair `.vsil-why` / `.vsil-note` display rules with `:not([hidden])` so your stylesheet does not unhide `QUIET` descriptions (see also [examples/gui_starter/style.css](../examples/gui_starter/style.css)):

```css
/* Keep [hidden] descriptions hidden visually while styling visible reasons */
.vsil-why:not([hidden]),
.vsil-note:not([hidden]) {
  margin-left: 0.4rem;
  font-size: 0.85em;
  color: light-dark(#555, #bbb);
}
[aria-disabled='true'] {
  opacity: 0.5;
}
[data-write-status='sending'],
[data-write-status='queued'] {
  opacity: 0.75;
}
[data-write-status='applied'] {
  outline: 1px solid light-dark(#1b7a3d, #6ee7a0);
  outline-offset: 2px;
}
[data-write-status='not-applied'],
[data-write-status='unknown'] {
  outline: 1px solid light-dark(#b00020, #ff8a80);
  outline-offset: 2px;
}
```

The baseline stylesheet (`vehicle-sil-elements.css`, or `@vehicle-sil/gui-client/elements.css` from npm) also dims a variable part whose I/O exists but is not currently used by the ECU (`data-availability="inactive"`). Only the value and the controls of `<vsil-value>`, `<vsil-meter>`, `<vsil-slider>`, `<vsil-number>`, `<vsil-select>`, `<vsil-switch>`, and `<vsil-write>` are dimmed (`opacity: 0.65`), by a `:where(...)` rule with zero specificity and no `!important`. An ON `<vsil-switch>` stays opaque and uses grayscale to keep the white label legible. The controls stay operable. Notes, alerts, and focus rings are not dimmed, and the dimming does not stack with `data-stale`, a pending write (`sending` / `queued`), a disabled control, or `forced-colors`. It ends when the part returns to `active` or `unknown`. Any ordinary unlayered selector overrides it regardless of stylesheet order, for example `vsil-value output { opacity: 0.4; }`. To turn the dimming off:

```css
/* Turn off the baseline dimming of inactive variables */
:is(vsil-value, vsil-meter, vsil-slider, vsil-number, vsil-select, vsil-switch, vsil-write)
  :is(output, meter, input, select, button, .vsil-unit) {
  opacity: 1;
}
vsil-switch button {
  filter: none;
}
```

### Putting a timeline on your own screen

The element `<vehicle-sil-timeline>` draws a timeline file on a screen of your own: the chart of the steps and values, the failure and the tables, as the timeline page shows them. It is a standard custom element, so it works in plain HTML and in frameworks (Angular below is the tested model; for React, see "[In React](#in-react)"). Load one script and place one tag:

```html
<script src="/timeline/vehicle-sil-timeline.js"></script>
<vehicle-sil-timeline src="/api/timeline/3"></vehicle-sil-timeline>
```

| Where you get the element | File |
|---|---|
| A screen that the GUI server serves (`--web`, custom panels) | `timeline/vehicle-sil-timeline.js` of the server (served without the token, as the screen's files) |
| Prebuilt tools | `client/vehicle-sil-timeline.js`, with its types `client/vehicle-sil-timeline.d.ts` |
| The npm package of the client library | `import '@vehicle-sil/gui-client/timeline'` (an ES module with its types; defines `<vehicle-sil-timeline>` when a DOM is present and exports headless analysis helpers `readTimeline`, `buildModel`, `modelMetadata`, `valueAt`, `availabilityAt`, `decodeJ1939Id`, `filterCanFrames`, `filterEcuEvents`, `diffTimelines`, `earliestDivergenceMs`, `isWallClockVariable`, `WALL_CLOCK_VARIABLES`, and `TIMELINE_MESSAGES` plus element, event, and model types) |
| Repository | `build/gui-timeline/vehicle-sil-timeline.js` and `.d.ts` (built by `npm --prefix gui/web run bundle:timeline`). The smallest page is `build/gui-timeline/example.html` |

- **Opening an existing local timeline file**: when `vehicle-sil-gui` is running (including with `--web`), you can also open `http://127.0.0.1:<port>/timeline/` directly in the browser and use **Open a file** (or drag-and-drop, and **Compare baseline…**) to inspect any saved `.timeline.json` file without a token.
- The run of a GUI server: `src` is `/` and top-level `timeline_url` of the session summary (`front.timeline_url` / `session.timelineUrl` in the library), or fetch the JSON directly with `await front.timeline()`. On a manual run, pass `record: [...]` to populate variable `series[]` (`record_can: true` alone records CAN frames with `series: []`). Without a script, put the element inside `<vsil-timeline>` (a part of the client library, as in `examples/gui_starter/index.html`): it fetches the timeline JSON through the authenticated client (`client.timeline()`) and assigns `data` (and `hidden`) on the inner `<vehicle-sil-timeline>`, aborts in-flight fetches and clears `data = null` when `client.timeline_url` becomes `null`, and sets `data-timeline="missing-element"` with a one-time console warning if `<vehicle-sil-timeline>` has not been defined yet (switching to `shown` once defined). Other attributes remain yours.
- Token: the element sends its `token` property, else the token that the GUI's screens keep in the tab (`takeToken` of the library keeps it there), with `Authorization: Bearer`. Without a token the server answers 401, and the element says so.
- `src` must be on the page's own server (the same origin). The element does not follow a redirect, so that the token and the headers do not go to another address: it says that the address redirected. For a file from elsewhere, fetch it yourself and give it to `data`.
- The element works even under a CSP that allows no inline style (`style-src 'self'`; the GUI server's is less strict): its CSS is a constructable style sheet, not a `<style>` element.
- While it loads `src`, the element has `aria-busy="true"` and dims the file shown before.

Hover over the chart to see each signal's value at the same virtual time, or click the plot to pin the cursor. The mouse and keyboard controls, the colours and `Δt` are in "[Logic analyzer](gui.md#logic-analyzer)". When both are recorded, `sent` is the write and `seen` is the sampled value. A dash means no value is available at that time.

The event lane sits below the variable waveforms on the same virtual-time axis (and is omitted when the timeline has no steps). Events that share the exact same virtual timestamp are marked with a simultaneous-event tie line and `×N` badge; the step details tray below the chart lists all sibling events at that timestamp with an explicit note that display order does not imply causal order. Each variable lane head has an inline hide (`×`) button that emits a cancelable `variablehide` event (or hides the lane locally with an inline restore strip when `variables` is not externally controlled) without resetting zoom, cursor, or step selection.

For variable-to-variable comparisons (`compare[].variable`), watch bands follow the right-hand variable's recorded `sampled` values as zero-order-hold slices on both numeric and `bool`/`enum` lanes. When one condition combines multiple comparisons, each slice draws their intersection and omits empty intervals; intervals where the right-hand variable has no sample yet, lost samples at the file's limits (`dropped`), or (in `during` mode) has only samples before `from_ms` are left unshaded. When a variable-to-variable comparison fails, the failure banner shows both sides' values and sample times, and failure markers appear on both the left-hand lane and the unmet right-hand lane. Because JavaScript numbers round 64-bit integers beyond `±9007199254740991`, the viewer notes rounded integer values and keeps the exact 64-bit numbers in the failure message.

Every option below can be changed after the element is on the page. The element redraws once for the changes made together. A simple option is both an attribute (kebab-case) and a property (camelCase); objects are properties only. A value it cannot use is ignored with a warning in the browser's console (a number that is not one, a word of `hide` or a `theme` it does not know, `from` not before `to`), and the names of `variables` that match no variable are said above the chart.

| Attribute | Property | Type | Default | What it does |
|---|---|---|---|---|
| `src` | `src` | string | none | Address of a timeline file on the page's own server. A change loads it |
| `file-name` | `fileName` | string | The name the server gives, else the last part of `src` | The name shown for the file |
| `compare-src` | `compareSrc` | string (`string \| null \| undefined` on setter) | none | Address of a baseline timeline file on the same origin to overlay as a ghost comparison waveform |
| `compare-file-name` | `compareFileName` | string (`string \| null \| undefined` on setter) | The name the server gives, else the last part of `compare-src` | The name reported for the baseline file |
| | `data` | object or string | `null` | The file itself (its parsed JSON or its text). While it is not `null`, it is shown instead of `src` |
| | `compareData` | object or string | `null` | The baseline comparison file (parsed JSON or text). While not `null`, it is overlaid instead of `compareSrc` |
| | `token` | string | The GUI's token of the tab | The token sent with `src` and `compareSrc`. A property only, so that it stays out of the page's markup |
| | `headers` | object | `null` | More request headers sent with `src` and `compareSrc` (string values), for a file behind your own server |
| `lang` | `lang` | `'en'`, `'ja'`, or a language in `messages` | The browser's language, else `'en'` | The language of the texts (attribute and JS property) |
| | `messages` | object | `null` | Texts to add or change: `{ <language>: { <key>: <text or function> } }`, with the keys of `VehicleSilTimeline.MESSAGES.en` (on `globalThis` once the script is loaded; the source is `gui/timeline/src/messages.ts`). A language here can be named in `lang`. A key it lacks comes in English |
| `cursor` | `cursor` | number (ms) | none | The cursor time |
| `step` | `step` | number | none | The chosen step (its `index`): marked on the chart and in the table, and shown |
| `from`, `to` | `from`, `to` | number (ms) | Around the failure, else the whole run | The part of the run shown |
| `divergence-at` | `divergenceAt` | number (ms) | `null` | Draws a dash-dot divergence marker at the given virtual timestamp (`>= 0`) and enables the **Show divergence** toolbar button |
| `variables` | `variables` | Names separated by commas or spaces; an array of strings | All | The lanes to draw, in this order: a variable name, or a prefix ending in `*`. Without it, the inputs of the scenario come first, then the others |
| | `labels` | object | `null` | A label for a variable, by its name, shown in its lane above the name |
| `hide` | `hide` | Words separated by spaces (or commas) | none | The parts to leave out: `header`, `summary`, `toolbar`, `help`, `steps` (the lane of the steps), `events` (the ECU events strip and drawer), `can` (the CAN frames drawer), `faults` (the fault bands, Faults strip, summary, and drawer), `readout`, `legend`, `tables` |
| `compact` | `compact` | boolean (presence enables; `compact="false"` disables and removes the attribute) | off | Narrower lane heads, lower number lanes and smaller text, for a small box |
| `theme` | `theme` | `light`, `dark`, `auto` | `auto` | The colours. `auto` takes the `color-scheme` of the page around the element: with `light dark` (as the sample screens and the timeline page declare), the browser's light or dark setting; where the page declares none, light |

The getters of `cursor`, `step`, `from` and `to` return what the element shows now, also after the user has changed it. Read-only getters `loadedTimeline` and `loadedCompareTimeline` return the parsed primary and baseline `TimelineDocument` objects currently loaded (or `null`) so hosts can run `diffTimelines()` / `earliestDivergenceMs()` without a second fetch. The methods are `reload()` (loads `src` — and `compareSrc`, if set — again), `jumpToFailure(options?)` (jumps to the failure timestamp, pins the cursor, selects the failed step, preserves current zoom span by default when zoomed in, or frames an explicit `leadMs` / `trailMs` window around failure without writing sticky `from`/`to`), `focusStep(index, options?)` (focuses a 1-based step index, pins the cursor to its virtual timestamp, and preserves the viewport when `{ preserveZoom: true }`), `resetView()` (shows the whole run), `pan(fraction)` (shifts the view horizontally by a fraction of its span), `zoomOut()` (widens the view around its midpoint), `pinCursor(atMs)` (clamps and pins the cursor at `atMs`, panning into view if needed, and emits `cursorchange`), and `unpinCursor()` (clears a pinned cursor and any `Δt` reference). When `variables` is set, the element hides its built-in participant checkboxes so host-managed filters never conflict.

| Event | When | `detail` |
|---|---|---|
| `load` | A file is shown | `{ file, manual, scenario, status, start, end, recordedTo, stepCount, eventCount, canFrameCount, failure, variables, faults }` (`status` as the file writes it; `start` and `end`: the whole run in ms; `variables`: metadata including `relatedToFailure` and `changedNearFailure`; `faults`: parsed `faults[]` entries, empty when absent) |
| `error` | A file cannot be shown. The element shows the reason too | `{ message, status }` (`status`: the HTTP status, or `null`) |
| `compareload` | A baseline comparison file is loaded and overlaid | `{ file }` |
| `compareerror` | A baseline comparison file cannot be shown (the primary timeline stays visible and the reason appears in the dedicated comparison alert) | `{ message, status }` (`status`: the HTTP status, or `null`) |
| `cursorchange` | The user moves or pins the cursor (the pointer, the arrow keys, jump methods) | `{ cursor }` |
| `stepselect` | The user chooses a step (on the chart, its number in the table, or `jumpToFailure()` / `focusStep()`) | `{ step }` |
| `viewchange` | The user zooms or moves the view (including `jumpToFailure()`, `focusStep()`, `resetView()`, `pan()`, `zoomOut()`) | `{ from, to }` |
| `variablehide` | The user clicks a variable lane's hide (`×`) button (bubbles, cancelable; call `preventDefault()` when the host manages `variables`) | `{ variable }` |
| `opencan` | The user activates a fault bar in the **Faults** strip or clicks **Open CAN** in the **Communication faults** drawer (pins cursor at fault start; standalone `page.js` navigates to `../can?timeline=api/timeline/<run_id>&at=<ms>` for same-origin `/api/timeline/<id>` sources) | `{ atMs, fault }` |

- The events are `CustomEvent`. `load`, `error`, `compareload`, and `compareerror` do not bubble; the others do.
- A change made through a property or an attribute raises no event. So a screen can keep two timelines, or a timeline and its own chart, in step without a loop: `a.addEventListener('viewchange', (e) => Object.assign(b, e.detail));`.
- Size: the element is a block as wide as its container and as high as its contents. Give it a height (`max-height`, for example) and it scrolls inside.
- The slot `actions` puts your own buttons at the right of its header (the timeline page puts **Open a file** there).
- Its title is an `h2` (its parts use `h3` and `h4`), so that it sits under the `h1` of your page.

Its look is inside its shadow root: the CSS of your page does not reach in, and its CSS does not reach out. To change a colour, set its custom property (`--vst-` and the name below) on the element or on any element around it, such as `:root`. Give the light and the dark colour with `light-dark()`, and the element picks the one of its `theme`: `:root { --vst-bad: light-dark(#b00020, #ff8080); }`. A plain colour is used in both.

| Custom properties | Used for |
|---|---|
| `--vst-bg`, `--vst-panel`, `--vst-fg`, `--vst-muted`, `--vst-border`, `--vst-grid` | The background, the panels, the text, the lines |
| `--vst-sent`, `--vst-seen`, `--vst-base`, `--vst-true` | The values the scenario sent, the values seen, the base of a line, a true bool |
| `--vst-ok`, `--vst-ok-fill`, `--vst-ok-bg`, `--vst-bad`, `--vst-bad-fill`, `--vst-bad-bg`, `--vst-warn`, `--vst-warn-fill`, `--vst-warn-bg`, `--vst-neutral`, `--vst-neutral-fill` | Passed, failed, warnings, and steps without a result |
| `--vst-unrecorded`, `--vst-e0`, `--vst-e1`, `--vst-e2`, `--vst-cursor`, `--vst-divergence`, `--vst-selection` | The time after the record, the states of an enum, the cursor, the earliest-divergence marker, a selection |

In Angular, allow the element with `CUSTOM_ELEMENTS_SCHEMA`, import the script once, and bind properties to signals and events to methods. The working model is `gui/web/src/app/run/timeline-view.ts` (the **Show the timeline here** of the sample screens, which imports the script when it is first shown):

```ts
import { CUSTOM_ELEMENTS_SCHEMA, Component, input, signal } from '@angular/core';
import '@vehicle-sil/gui-client/timeline';
import type { VehicleSilTimelineEventMap } from '@vehicle-sil/gui-client/timeline';

@Component({
  selector: 'app-run-timeline',
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `<vehicle-sil-timeline
    [src]="src()" [cursor]="cursor()" [variables]="['Engine.*']" [compact]="true"
    (cursorchange)="onCursor($event)" />`,
})
export class RunTimeline {
  readonly src = input.required<string>();
  readonly cursor = signal<number | null>(null);
  onCursor(event: Event): void {
    this.cursor.set((event as VehicleSilTimelineEventMap['cursorchange']).detail.cursor);
  }
}
```

- The npm package gives the element as an ES module. If you import the plain script instead (`client/vehicle-sil-timeline.js`), the Angular build warns that it is not an ES module: add the module you import to `allowedCommonJsDependencies`.

#### In React

Import `@vehicle-sil/gui-client/react` once to register the tested JSX intrinsic element types for all `vsil-*` parts and `<vehicle-sil-timeline>` (verified in CI against React 18 and React 19 with `npm run verify:consumers`).

- **React 19**: pass properties (`variables`, `labels`, `compact`) and lowercase custom-event props (`onload`, `onerror`, `oncursorchange`) directly in JSX. Use lowercase `onload` / `onerror` (not PascalCase `onLoad` / `onError`, which React intercepts as synthetic events that never fire for custom-element `CustomEvent`s).
- **React 18 (and 19)**: use a `ref` and `useEffect` to set object properties (`data`, `labels`, `messages`, `headers`, `token`), boolean `compact`, and `addEventListener` listeners:

```tsx
import { useEffect, useRef } from 'react';
import '@vehicle-sil/gui-client/react';
import '@vehicle-sil/gui-client/timeline';
import type { VehicleSilTimelineElement } from '@vehicle-sil/gui-client/timeline';

export function RunTimeline(props: { src: string; onCursor: (ms: number | null) => void }) {
  const ref = useRef<VehicleSilTimelineElement>(null);
  const { onCursor } = props;
  useEffect(() => {
    const timeline = ref.current;
    if (!timeline) return;
    timeline.labels = { 'Engine.engine.speed': 'Speed' };
    timeline.compact = true;
    const listener = (e: Event) =>
      onCursor((e as CustomEvent<{ cursor: number | null }>).detail.cursor);
    timeline.addEventListener('cursorchange', listener);
    return () => timeline.removeEventListener('cursorchange', listener);
  }, [onCursor]);
  return <vehicle-sil-timeline ref={ref} src={props.src} hide="help" />;
}
```

Note on CAN frames inside `<vehicle-sil-timeline>`: its synchronized CAN drawer toggles between **Raw CAN** and **J1939 frames** (`mode: 'j1939'`). Both modes stay stateless 1-frame = 1-row views; when J1939 Transport Protocol frames (PGN `0xEC00` / `0xEB00`) are present in **J1939 frames** mode, the drawer shows a 1-line notice directing you to `/can` or `.canlog` queries for reassembled multi-frame J1939 messages.

For full framework setup examples—including a React 19 `createFront()` + `front.variables()` alias-map + `<vehicle-sil-timeline>` recipe—see "[Framework setup](../gui/client/README.md#framework-setup)" in `gui/client/README.md`.

### Screen template (`gui_starter`)

[examples/gui_starter](../examples/gui_starter/) is a screen of parts that you copy and change: HTML with the parts (status, run and time controls, a slider, values, a lamp, buttons that write, the scenario of the next run and its result, and the timeline element), a short script of your own and a stylesheet. It has no build step and no copy of the library (it loads the parts and the library from `vsil/`). In the prebuilt tools archive, it is shipped at `tools/current/gui_starter/`. By contrast, [examples/gui_custom](../examples/gui_custom/README.md) (the custom HTML/CSS screen without `<vsil-*>`) is **not** bundled in the prebuilt tools archive; obtain it from a repository checkout or the matching release tag on GitHub (for example, `v0.16.0`) and pass it to `vehicle-sil-gui --web`.

- It is written for the example ECUs of `examples/ecu_main`. To use your own, change the `variable` attributes (the guide shows how).
- `main.js` is the layer "a script of your own" of "[Build your own screen](#build-your-own-screen)": a custom accessible `role="meter"` gauge driven directly by `view.current_value`, and an in-run direct-write button that pins `run.target` and handles `ActionError`.
- Its README explains how to use it.
- `scripts/verify-web.py` serves this template with `--web` and runs it in a browser, against the stub launcher (`gui/server/tests/stub_launcher.py`) and a fake Control Server (the end-to-end test `starter.spec.ts`).

### Use from tools without a screen

[examples/gui_client](../examples/gui_client/) in the repository has single-file examples in plain JavaScript that call the API without a screen (Node 22 or later). They are not included in the prebuilt tools archive.

| File | Contents |
|---|---|
| `run.mjs` | Written with only the standard `fetch` and `WebSocket`, without the library. |
| `run-with-library.mjs` | Uses the low-level entrypoint of the client library (`vehicle-sil-gui-low.mjs` with its sibling `chunks/` directory). |
| `front.mjs` | Uses the front door of the library (`connect()`, `status`) to start a run and wait for its result. |
| `variables.mjs` | Reads and writes ECU variables with the library. |

- `run.mjs` and `run-with-library.mjs` check, start a run, read the events, wait for the end, and return an exit code from the result.
- `front.mjs` starts a run through `client.run.start()`, prints each change of `client.status`, and returns an exit code from `result.ok` (a refused start prints the `ActionError` code and its findings). "The front door (`connect()`)" in [gui/client/README.md](../gui/client/README.md#the-front-door-connect) describes what it shows and how each operation ends.
- `variables.mjs` starts paused, writes one value before the first step, advances and pauses, and checks the value at the paused time (exit code 0 if it is as expected).
- The URL is passed in an environment variable (as an argument, the token would be visible to other users in the process list).

  ```sh
  VEHICLE_SIL_GUI_URL='<URL the server printed>' node examples/gui_client/run.mjs simulation.yaml --stop-at-ms 1000
  ```

- For a finite run, pass `--stop-at-ms` with the virtual stop time in milliseconds (an integer from 1 to 1000000000000). Without it, the run continues until stopped.

- They run outside a browser, so they send the server's own origin as `Origin`.
- A tool of your own sends the token, the part of the URL after `#token=`, as `Authorization: Bearer <token>` with every `api/` request, and in the first WebSocket message (`auth`); not when the server runs with `--no-auth`. A `GET` needs no `Origin`; a `POST` and the WebSocket do. A check of a dashboard file with `curl` in CI is in "[Dashboard files](gui-screens.md#dashboard-files)".

### Read the launcher's results

The check result, the run result, findings and launcher events come from the launcher. The GUI server relays them unchanged, and the client library passes on every key of them. Its typed fields (for example `traffic` of the run result) follow the launcher's format versions (`vehicle_sil_check`, `vehicle_sil_run`, `vehicle_sil_events`). Every object read from the launcher also has `raw`, the launcher's object as it arrived, so a screen or a panel can read a key that the types do not name without a new library. Values in `raw` are unchecked: check their type, and show them as text. An event that the library does not know reaches only `client.connection.onBatch`. See "The launcher's keys (`raw`)" in [docs/gui-client-low-level.md](gui-client-low-level.md#the-launchers-keys-raw).

```ts
const result = client.session.session.get()?.result; // RunResult | null
for (const network of result?.traffic?.networks ?? []) console.log(network.name, network.delivered);
const strict = result?.raw?.['strict']; // a key without a typed field: unknown
```

For scenario step failures and `expect_can` evidence, read the typed `step.failure` (`conditions`, `writes`) and `step.can_evidence` (`matched_count`, `signals`) directly from `front.scenario.get()?.steps` instead of parsing `step.message` or dropping down to `raw`. Absent fields are omitted (`undefined`), whereas present empty arrays (`conditions: []`, `writes: []`, `signals: []`) and `matched_count: 0` are preserved.

```ts
for (const step of front.scenario.get()?.steps ?? []) {
  if (step.failure) {
    console.log(step.index, step.failure.conditions.length, step.failure.writes.length);
  }
  if (step.can_evidence) {
    console.log(step.index, step.can_evidence.network, step.can_evidence.matched_count);
  }
}
```

Check the run result and each required observation separately. For sweep rows (`SweepCaseResult`), `row.ok` indicates whether the run succeeded, not whether every required observation was collected. `0` and `false` are valid observed values; `null`, `undefined`, and missing keys indicate missing observations. Checking whether an observed value meets pass/fail criteria is also separate.

```ts
// Check the run result and each required observation separately.
function readObserved(row: SweepCaseResult, required: readonly string[]) {
  if (!row.ok) throw row.error ?? new Error('Run failed');
  for (const key of required) {
    if (!Object.hasOwn(row.values, key) || row.values[key] == null) {
      throw new Error(`Missing observation: ${key}`);
    }
  }
  return row.values;
}
```

### Rules for building a screen

The library does not enforce these rules for you. The sample screens follow them; do the same on your own screen.

| Rule | If you do not |
|---|---|
| Leave out a choice that is not made (send no `null`) in check and start requests | The server rejects the request with 400 `invalid-field`. |
| Before writing, check whether the variable can be written | The server rejects the write (`refused` of `WriteError`), but you cannot show in advance that it is disabled. |
| Check whether a value is stale, and show it | A stale value looks like the current value. |
| Tell monitoring variables apart from the variables the ECU declared | Monitoring variables get mixed in with the application's variables. |
| Find out over HTTP why a handshake was rejected | The browser cannot see the reason. |

**Check and start requests**:

- A choice that is not made is a field that is left out: the server refuses `null`. The fields are the keys of the launcher's request file, with its names and value forms (`variant`, `params`, `scenario`, `disable`, `enable`, `manual`, `strict`, `speed`, `start_paused`, `stop_at_ms`, `late_tolerance_ms`). Check resolves the run’s time step and checks the requested stop time, speed and paused start.
- Do not put a name from `disable` into `manual` (the launcher refuses it).
- If a scenario is selected, set `start_paused` to false (a scenario cannot start paused).
- Pass only a boolean or `undefined` for `start_paused` (and for the `<vsil-run-controls>` `startPaused` JS property). Non-boolean inputs (such as `"false"`, `"true"`, `null`, numbers, arrays, or objects) are rejected with `invalid-argument` / `refused` with no implicit boolean coercion; text `check()` retains `unknown-field`, and HTML attribute rules (`start-paused` presence and `"false"`) remain unchanged.
- Send a check only after the response to the previous check (the server runs checks one at a time). The front door's `check()` does this for you, and shares a check of the same intent and file that waits or is on its way; do it yourself with the low-level `client.check()`.

**Whether a variable can be written**: if you build your widgets with `client.variables.bind`, `block` of `state` checks these rules. A screen that calls `write` directly checks them itself.

- A variable whose `writable` is false (`output`) cannot be written.
- A `parameter` can be written only before the first step (`holding` of the launcher's `state`; `isHolding(session)` in the library). Direct `front.run.start(..., { parameters })` validates against the real Run's Step-0 catalog without relying on a cached `check()` result: only required controllable ECUs (`peers[].step0_eligible === true`) are eligible targets (optional, disabled, or non-controllable participants are rejected as `not-step0-target` before any write), followed by existence, `role === 'parameter'`, `writable === true`, type, enum item, and range. For enum parameters, both names and numeric values are validated against declared items and range (`out-of-range` for declared items outside range, `invalid-argument` for undeclared names/values or non-safe integers), preserving valid enum names as strings on the wire. On `LaunchDraft.stageParameters(...)`, edit-time rejection against known non-parameters is retained (leaving draft state unchanged on failure); if ECU definitions change externally and `stageParameters` rejects an edit due to an older check result, await `draft.check({ fresh: true })` and then re-edit (`front.check()` alone does not refresh the draft's own check result). Receipt (`all_queued === true` + valid `seq`) confirms queueing only; application happens on the first step. On Step-0 validation failure after start, the client sends zero writes and zero automatic resumes, leaving the run held paused for explicit manual inspection and stop (the guarantee covers zero initial writes and zero automatic resumes by this client—not zero ECU cycles during a manual stop). If a partial receipt (`write-not-queued`) or lost write/resume response occurs, the client does not auto-resume, auto-resend, or auto-stop—show the error and guide the operator to inspect state, stop the run, and start a fresh run. Concurrent time commands from another tab or external client during Step-0 staging are outside this guarantee.

  To stop a held run explicitly after checking `error.detail?.target` (without auto-stopping inside `catch` or acting on a different run):

  ```js
  const target = error.detail?.target;
  const held = front.run.current();
  if (
    held &&
    target &&
    held.instance === target.instance &&
    held.run_id === target.run_id &&
    held.status.get().state === 'paused'
  ) {
    await held.stop();
    await held.done({ timeoutMs: 10000 });
  }
  ```
- A write that the launcher does not take now cannot be written: `allowed.write` of the launcher's `state` (`launcherState` of the session copy) is not `ok`, for example with `scenario-running` while a scenario plays, and until a `state` with `allowed.write` has arrived the launcher has not said that it takes one (`unsupported`). Read it with `launcherAnswer(launcherState, 'write')` (`block` is `launcher`, with the code and the sentence in `launcherReason`); do not decide it from `scenario` of the session copy, so that the screen follows the launcher when its rule changes. This comes before the `parameter` prediction.
- A participant not connected to the Control Server (`peers[].connected` of `client.variables.state` is false) cannot be written either.

**Whether a value is stale**: `condition` of `bind`'s `state` reports `stale` with the reason. A screen that uses `watch` directly checks this itself.

- When `client.variables.state` is `ready` and has a `reason`, reading values keeps failing (the values are the last ones read).
- Values of a participant that is not connected are stale too.

**Monitoring variables**: decide which variables the ECU did not declare (`ecu.connected`, `peer.*`, `j1939.*`, `can.*`, `lin.*`, `eth.*`) by `builtin` — available both before a run in `participants[].variables[].builtin` of `check` and during a run in `client.variables.state.peers[].variables[].builtin` (`VariableInfo.builtin`). Fall back to the name prefix (`ecu.`, `peer.`, `j1939.`, `can.`, `lin.`, `eth.`) only for older launchers or servers that do not send `builtin`.

**Why a handshake was rejected**: when the WebSocket handshake is rejected, the browser cannot see the reason. When `client.connection.failures` grows, call `client.loadApp()` again: the HTTP response (its error text) gives the reason.

**A participant you started yourself is still running**: currently, the only sign that a participant remains after the run is a line of text in the launcher's log (the `vehicle_sil_launch` lines). There is no machine-readable field for it.

#### Held inputs, reconnect recovery, and bus observation

- **Held or momentary inputs**: the GUI server does not automatically reset variable values when a browser tab closes or a WebSocket disconnects (`POST api/write` is stateless HTTP, separate from `/ws`, so automatic server-side resets would overwrite other tabs or scripts and could fire late after a silent drop). Handle release according to your use case:
  1. **Held GUI controls (press-and-hold buttons, pedals)**: use `createMomentary()` and `bindMomentary()` from `@vehicle-sil/gui-client/ui` (see Recipe 6 in [gui/client/README.md](../gui/client/README.md#6-momentary-ui-buttons-true---false-and-paused-vs-running)). They serialize writes through `enqueue()`, track multi-source pointer/keyboard holds with pointer capture, release on `blur`, `visibilitychange`, `running -> paused`, and `pagehide` (with `{ keepalive: true }`), and surface `state.release_unconfirmed: true` (never sending an automatic compensating release write) after an offline release or uncertain `on`. If you wire handlers yourself, pass `{ keepalive: true }` in `pagehide` (supported on both `front.variable(ref).enqueue/write` and `getLowClient(front).variables.enqueue/write`) so `fetch()` keeps `Authorization` and `Origin` while the page unloads (`navigator.sendBeacon` fails with 401 when token authentication is enabled, and cross-origin `fetch` bypassing a dev proxy fails with 403). Limits: sudden network loss without reconnect or a browser crash still leaves the last written value. Guarding against crashes requires an ECU-side watchdog (heartbeat variable), which means modifying the ECU, only works reliably near `x1` speed (browser wall-clock heartbeats false-trigger at `x4`/`max` and lag at `x0.1`), consumes operation history (256 server / 64 client) and recording capacity (`MAX_WRITES = 2000`), and requires multi-tab screens to send heartbeats only from the active tab.
  2. **Deterministic virtual-time pulses (while paused)**: use high-level `front.variable(ref).enqueue(value, { atMs, late })` (or `getLowClient(front).variables.enqueue(...)` from `@vehicle-sil/gui-client/low` for multi-variable atomic writes). While paused, `await` `enqueue()` for both edges (`atMs: T` and `atMs: T + holdMs`), then advance with `front.time.runUntil(...)` or `front.time.step(...)` (to at least the start of the ECU step that applies the second edge; see Recipe 3 in [gui/client/README.md](../gui/client/README.md#3-deterministic-writes-while-paused-enqueue---step--rununtil---applied)), and finally `await` each `queued.applied()`. High-level `applied()` (and `write()`) rejects immediately with `'run-paused'` while stationary paused unless `{ allowPausedWait: true }` is passed, and even with `{ allowPausedWait: true }` it stays bounded by real-time `timeoutMs` (default 10 s) and rejects immediately on WebSocket disconnect (`'disconnected'`, outcome `'unknown'`); advance time before awaiting `applied()`, or pass `{ allowPausedWait: true }` only when another actor will advance time. Because `enqueue()` awaits the ECU queue barrier (`WAIT_FOR_QUEUED`), the pulse completes deterministically with zero `sleep()` calls and even if the browser disconnects after queuing. Virtual-time-aware watchdog suspension while healthy and paused/holding (finite `timeoutMs`, never `Infinity`; pass `signal: AbortSignal.timeout(ms)` for a wall-clock cap while paused) applies only to low-level `getLowClient(front).variables`. Do not use scheduled `atMs` pulses for live running buttons (`x1`/`x4`/`max`): `front.clock.sim_ms` lags by WebSocket batching (`batchMs`, default 100 ms) plus RTT, so `late: 'reject'` drops writes and `late: 'apply'` collapses both writes onto the same step (zero width).
- **Reconnect recovery**: the GUI server sends WebSocket heartbeats every 30 seconds (clients do not need to send their own ping, and a silent network drop can take up to about 30 seconds to detect). While reconnecting—including after the socket opens and before `hello` and `synced` arrive—`session.ready` stays `false`, `status.link` is not `online`, and `bind` keeps `block: 'disconnected'`. When `hello` and `synced` arrive, the client updates its variable state before marking `session.ready` `true` (and `status.link` `'online'`), so code reacting to reconnect immediately sees the current run's variables. On reconnect to the same running simulation, session sync (`session.ready` / `can_write`) unblocks writes immediately, while cached variable readings stay `stale` (`why: 'connection'`) until each variable receives its first post-reconnect `values` sample (runs that already ended report `ended`).
- **Bus observation (`ecu.connected` vs `Spy`)**: setting an ECU's `ecu.connected` to `false` disconnects that participant from its buses while its steps keep running; it does not report what other ECUs actually transmit on the bus. To observe real bus traffic in the GUI, add a `Spy` participant (`Spy::watch<M>()`; see [j1939-guide.md](j1939-guide.md)): its variables (`count`, `last_ms`, `period_ms`, `size`, `invalid`, `spy.missed`, `stale`, `.state`) appear automatically on the dashboard. Remember that the GUI polls latest values rather than streaming every raw frame (see "[Live polling vs deterministic capture](gui.md#live-polling-vs-deterministic-capture)").


## Control reason codes, caution codes, and `--time-policy`

Each entry in `front.controls` (`start`, `stop`, `force_stop`, `pause`, `resume`, `step`, `run_until`, `speed`, `save`) is `{ ok, reason, caution }`. Always branch on `reason.code` and `caution.code` rather than matching the English `message`.

**`controls.*.reason.code` (when `ok` is `false`):**

| Code | Owner | Controls | Meaning |
|---|---|---|---|
| `connecting` | Client | All except `stop`/`force_stop` | WebSocket is still connecting or awaiting initial sync (`hello` + `synced`). |
| `offline` | Client | All except `stop`/`force_stop` | Connection to the GUI server is down; the client reconnects automatically. |
| `rejected` | Client | All except `stop`/`force_stop` | The GUI server rejected the token; open the new URL printed by the server in a new tab, or paste it into the address bar and reload. |
| `incompatible` | Client | All except `stop`/`force_stop` | Protocol version mismatch between client and GUI server. |
| `busy` | Client | All except `save` | An earlier request for the same operation from this page has not been answered yet. |
| `starting` | GUI server / Client | `start`, `stop`, `force_stop` | A run start is in flight and cannot yet be identified or overlapped. |
| `already-running` | GUI server / Client | `start` | A run is already active; stop it and wait for it to end before starting another. |
| `can-monitor-active` | GUI server | `start` | A standalone external CAN monitor is active; disconnect it before starting a simulation run. |
| `launcher-unusable` | GUI server | `start` | The configured `vehicle_sil_launch` failed its probe or version/feature check. |
| `shutting-down` | GUI server | `start`, `stop`, `force_stop`, `save` | The GUI server is shutting down and accepts no new operations. |
| `not-running` | GUI server / Client / Launcher | `stop`, `force_stop`, `pause`, `resume`, `step`, `run_until`, `speed` | No active simulation run (or the simulation has already ended). |
| `already-stopping` | GUI server / Client | `stop` | A graceful stop was already requested; wait for it to finish, or use `force_stop`. |
| `not-stopping` | Client | `force_stop` | Request a graceful `stop` first; `force_stop` is the second step. |
| `already-forced` | GUI server | `force_stop` | A forced stop was already requested; wait for the launcher to exit. |
| `save-disabled` | GUI server | `save` | The GUI server was started with `--no-save`. |
| `paused` | Client | `pause` | The simulation is already paused (pressing Pause would change nothing). |
| `not-paused` | Client / Launcher | `resume`, `step`, `run_until` | On `resume` (Client): simulation is not paused. On `step` (Launcher): stepping requires a paused simulation. On `run_until` (Client / Launcher): simulation is running or the paused stop point (`paused_at_ns`) is undetermined (high-level `controls.run_until`; the low-level API keeps its existing contract). |
| `not-set-up` | Launcher | `step`, `run_until` | Participants have not finished setting up yet (`step` and `run_until` unlock once setup completes). |
| `outside-real-time` | Launcher | `pause`, `step`, `run_until` | Run is connected outside the simulation (`--connect` or enabled `role: bridge`) under `--time-policy realtime` (default). `controls.speed` remains `ok: true` with `min: 1, max: 1, fastest: false` (sending a speed other than `1` is refused by the launcher with `outside-real-time`). Only `resume`, `speed: 1`, and `stop` are accepted. |
| `unsupported` | Client | `pause`, `resume`, `step`, `run_until`, `speed` (and variable `write`) | The launcher has not yet sent a `state` event for this run, its `state.allowed` has no entry for the operation, or (for high-level `run_until`) `time_epoch` is missing or invalid (the low-level API keeps its existing contract). |
| `refused` | Client (fallback) | Any | Fallback code if a server or launcher `allowed` entry returned `ok: false` without a `reason` code. |

On variable writes (`front.variable(ref).get().why.code` / `state.allowed.write`), the launcher also emits `scenario-running` (while a scenario runs prior to a passed `after_scenario: 'pause'` handover) and `no-control-server` (when a launcher run has no Control Server; every run that the GUI server starts has one, so a screen does not normally see it). Commands sent with invalid arguments can also be refused by the launcher with `out-of-range`, `missing-argument`, or `not-a-time-command` (see "[Reason codes](simulation-events.md#reason-codes)" in `simulation-events.md`).

**`controls.*.caution.code` (when `ok` is `true`, but something is worth warning about):**

| Code | Owner | Controls | Meaning |
|---|---|---|---|
| `outside-not-real-time` | Launcher | `pause`, `step`, `run_until`, `speed` | Run is connected outside the simulation with `time_policy: 'free'`: the operation is accepted, but external devices do not pause for virtual time and bridge frames continue both ways (the run ends with the note `outside-time-changed` after the first such command). |
| `command-changes-allowed` | GUI server | `save` | The GUI server was started with `--allow-command-changes`: saving can modify executable commands and create new files, so anyone with the token (or any local process under `--no-auth`) can run commands as this user. |

**`--time-policy` precedence and `free` default speed (`max`):**

- **Precedence**: on the CLI, an explicit `--time-policy` (including `--time-policy realtime`) overrides `time_policy` in a `--request` file. When omitted in both (or omitted in GUI `Intent.time_policy`), the default is `realtime`.
- **Under `realtime` (default)**: when connected outside (`connect` or an enabled `role: bridge` participant), speed is locked to `1` (real time). Omitting speed runs at `1` with note `outside-speed-set`; requesting any speed other than `1`, `start_paused: true`, or `after_scenario: 'pause'` fails check with error `outside-real-time`.
- **Under `free`**: the time lock is lifted, so speed falls back to the normal non-locked default — explicit `speed` / `--speed`, otherwise the entry point's default (`1` real time from the GUI server; `max` as fast as possible from the CLI or Python). On the CLI or Python, set both `time_policy: 'free'` and `speed: 1` if you want real-time pacing with pause/step; from the GUI, pass `speed: 'max'` if you want fastest.


## See also

| Document | Contents |
|---|---|
| [gui.md](gui.md) | Starting and configuring the GUI server, CLI arguments, security, time control, scenarios, and ECU variables |
| [gui-screens.md](gui-screens.md) | The sample screens (Run, Variables, Network design, CAN), dashboard files, and custom panels |
| [Build your own screen for the browser GUI](howto/gui-screen.md) | How to build a screen that shows one variable, starting from the screen template |
| [gui/client/README.md](../gui/client/README.md) | The client library (`connect()`, recipes, the `vsil-*` parts, framework setup) |
| [gui-client-low-level.md](gui-client-low-level.md) | Low-level `createClient()` API, full exports, `variables.bind()`, and lifecycle |
| [gui/protocol/README.md](../gui/protocol/README.md) | The server's HTTP and WebSocket API |
| [examples/gui_starter/README.md](../examples/gui_starter/README.md) | How to use the screen template |
| [external-api.md](external-api.md) | Tag-pinned index of external API specs, OpenAPI/JSON Schemas, manuals, and runnable examples |
