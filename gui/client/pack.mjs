// Makes the client library a .tgz that npm can install. It ships with the release, and .github/workflows/publish-npm.yml
// puts that same file on the npm registry when the release is published.
// Run `npm run pack:client` in gui/web (it borrows esbuild and TypeScript from gui/web/node_modules; no new dependency).
//
//   node ../client/pack.mjs [--out <dir>] [--version <x.y.z>]
//
// Contents: dist/index.js (one ESM bundle), dist/elements.js (the parts, importing ./index.js), types/ (.d.ts), timeline/ (the element <vehicle-sil-timeline> of
// gui/timeline as a script, the same as an ES module for @vehicle-sil/gui-client/timeline, and its .d.ts),
// package.json (exports), README.md, README.ja.md,
// LICENSE. Checked after it is made: Node imports the installed package, and the TypeScript example of
// examples/gui_starter/README.md (and of README.ja.md), the example of the parts section of README.md and a use of the element type-check with the module
// resolutions nodenext and bundler.
// Exit codes: 0 made, 1 failed, 2 usage error.
import { execFile, execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { buildElements } from './build-elements.mjs';
import { buildTimelineEsm, bundle as buildTimelineBundle } from '../timeline/build.mjs';

const CLIENT = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = resolve(CLIENT, '../..');
const WEB = join(REPOSITORY, 'gui', 'web');
const NAME = '@vehicle-sil/gui-client';
const TIMELINE = join(REPOSITORY, 'gui', 'timeline');
/** A screen's use of the element and headless helpers, type-checked against the package. */
const TIMELINE_EXAMPLE = `
import {
  TIMELINE_MESSAGES,
  buildModel,
  decodeJ1939Id,
  filterCanFrames,
  filterEcuEvents,
  modelMetadata,
  readTimeline,
  valueAt,
} from '@vehicle-sil/gui-client/timeline';
import type {
  TimelineDocument,
  TimelineModel,
  VehicleSilTimelineElement,
} from '@vehicle-sil/gui-client/timeline';
const timeline: VehicleSilTimelineElement = document.createElement('vehicle-sil-timeline');
timeline.src = '/api/timeline/3';
timeline.token = null;
timeline.variables = ['Body.*'];
timeline.labels = { 'Body.body.speed': 'Speed' };
timeline.hide = 'tables help';
timeline.compact = true;
timeline.lang = 'ja';
timeline.from = 0;
timeline.addEventListener('load', (e) => console.log(e.detail.status, e.detail.end));
timeline.addEventListener('error', (e) => console.log(e.detail.message, e.detail.status));
timeline.addEventListener('cursorchange', (e) => console.log(e.detail.cursor));
timeline.addEventListener('stepselect', (e) => console.log(e.detail.step));
timeline.addEventListener('viewchange', (e) => console.log(e.detail.from, e.detail.to));
const read = readTimeline({
  vehicle_sil_timeline: 2,
  recorded_to_ms: 100,
  scenario: null,
  variables: [],
  steps: [],
  series: [],
});
if (read.timeline) {
  const doc: TimelineDocument = read.timeline;
  const model: TimelineModel = buildModel(doc);
  const meta = modelMetadata(model, 'run.json');
  const sample = valueAt(model.vars[0]?.sampled, 50, model.recordedTo);
  const j1939 = decodeJ1939Id(0x18fef100);
  const frames = filterCanFrames(model.canFrames, { network: 'CAN1' });
  const events = filterEcuEvents(model.events, { level: 'error' });
  timeline.data = doc;
  void [meta, sample, j1939, frames, events, TIMELINE_MESSAGES];
}
document.body.append(timeline);
`;
/** What a screen writes to use the parts, type-checked against the package. */
const ELEMENTS_EXAMPLE = `
import '@vehicle-sil/gui-client/elements';
import '@vehicle-sil/gui-client/elements.css';
import {
  DEFAULT_UI_TEXT,
  setReasonText,
  setUiText,
} from '@vehicle-sil/gui-client/elements';
import type {
  SliderCommitMode,
  VsilBusGatesElement,
  VsilCaseSelectElement,
  VsilConfigSelectElement,
  VsilConfigSelectEventMap,
  VsilElementContracts,
  VsilMeterElement,
  VsilMomentaryElement,
  VsilNumberElement,
  VsilPartElement,
  VsilRunControlsElement,
  VsilSelectElement,
  VsilSessionElement,
  VsilSessionEventMap,
  VsilSliderElement,
  VsilSwitchElement,
  VsilVariantSelectElement,
  WriteFailure,
} from '@vehicle-sil/gui-client/elements';
setReasonText((reason) => (reason.code === 'busy' ? 'Wait a moment.' : null));
setUiText({ start: 'Run', 'no-configs': '(none)' });
setUiText(null);
const noConfigsLabel: '(no configurations)' = DEFAULT_UI_TEXT['no-configs'];
// @ts-expect-error A page-wide store must not reappear on the public entry.
type NoPageStore = typeof import('@vehicle-sil/gui-client/elements').pageIntent;
// @ts-expect-error Removed store type.
type NoIntentStore = import('@vehicle-sil/gui-client/elements').IntentStore;
// @ts-expect-error Removed store patch type.
type NoIntentPatch = import('@vehicle-sil/gui-client/elements').IntentPatch;
const sessionEl: VsilSessionElement = document.createElement('vsil-session');
sessionEl.draft.update({ scenario: 'scenarios/a.yaml' });
const chosenFile: string | null = sessionEl.draft.get().file;
sessionEl.url = 'http://127.0.0.1:8765/';
sessionEl.token = 'tok';
sessionEl.watchPeriodMs = 100;
sessionEl.file = 'simulation.yaml';
sessionEl.fileMode = 'selector';
sessionEl.addEventListener('vsil-status', (ev) => {
  const runState: string = ev.detail.run;
  void runState;
});
const configSelect: VsilConfigSelectElement = document.createElement('vsil-config-select');
configSelect.value = 'simulation.yaml';
configSelect.addEventListener('vsil-config-change', (ev) => {
  const f: string | null = ev.detail.file;
  void f;
});
const meterEl: VsilMeterElement = document.createElement('vsil-meter');
meterEl.variable = 'Engine.engine.speed';
meterEl.min = 0;
meterEl.max = 4000;
meterEl.low = 500;
meterEl.high = 3500;
meterEl.optimum = 2000;
meterEl.noUnit = false;
meterEl.quiet = 'waiting';
const partBaseCheck: VsilPartElement = meterEl;
const controls: VsilRunControlsElement | null = document.querySelector('vsil-run-controls');
if (controls) {
  controls.intent = { speed: 'max' };
  controls.labelStart = 'Run';
  controls.file = 'bench.yaml';
  controls.freeRun = false;
}
const caseSelect: VsilCaseSelectElement = document.createElement('vsil-case-select');
caseSelect.file = 'bench.yaml';
const variantSelect: VsilVariantSelectElement = document.createElement('vsil-variant-select');
variantSelect.file = 'bench.yaml';
const num: VsilNumberElement = document.createElement('vsil-number');
num.variable = 'Engine.e.rpm';
num.step = 50;
num.min = 0;
num.max = 8000;
num.periodMs = 20;
num.label = 'Set';
const sel: VsilSelectElement = document.createElement('vsil-select');
sel.variable = 'Engine.e.mode';
sel.periodMs = 50;
const sw: VsilSwitchElement = document.createElement('vsil-switch');
sw.variable = 'Engine.e.enabled';
sw.periodMs = 20;
sw.on = 'ON';
sw.off = 'OFF';
sw.quiet = 'read-only';
const mom: VsilMomentaryElement = document.createElement('vsil-momentary');
mom.variable = 'Engine.e.horn';
mom.on = 1;
mom.off = 0;
mom.allowWhilePaused = true;
mom.label = 'Horn';
mom.quiet = 'paused';
const slider: VsilSliderElement = document.createElement('vsil-slider');
slider.variable = 'Engine.e.throttle';
slider.min = 0;
slider.max = 100;
slider.step = 5;
const commitMode: SliderCommitMode = 'input';
slider.commitOn = commitMode;
slider.addEventListener('vsil-write-result', (ev) => {
  if (!ev.detail.ok) {
    const fail: WriteFailure = ev.detail;
    const phase: 'not-applied' | 'unknown' = fail.phase;
    void phase;
  }
});
const write = document.createElement('vsil-write');
write.variable = 'Engine.e.connected';
write.value = false;
write.periodMs = 100;
write.quiet = 'read-only';
const busGates: VsilBusGatesElement = document.createElement('vsil-bus-gates');
busGates.peer = 'Engine';
busGates.network = 'CAN1';
busGates.periodMs = 50;
const _contractChecks: (keyof VsilElementContracts)[] = [
  'vsil-session',
  'vsil-config-select',
  'vsil-meter',
  'vsil-bus-gates',
  'vsil-case-select',
  'vsil-momentary',
  'vsil-number',
  'vsil-select',
  'vsil-switch',
  'vsil-variant-select',
];
const _eventMapChecks: [VsilSessionEventMap?, VsilConfigSelectEventMap?] = [];
void [
  _contractChecks,
  _eventMapChecks,
  noConfigsLabel,
  chosenFile,
  sessionEl,
  configSelect,
  meterEl,
  partBaseCheck,
  busGates,
  caseSelect,
  variantSelect,
  num,
  sel,
  sw,
  mom,
  slider,
];
document.body.append(write);
`;

const FRONT_TYPES_EXAMPLE = `
import { connect } from '@vehicle-sil/gui-client';
import type { Front } from '@vehicle-sil/gui-client';
async function checkFrontTypes() {
  const front: Front = await connect({ waitForSync: true });
  await front.timeline();
  await front.timeline({ runId: '1' });
  await front.timeline({ url: 'api/timeline/1' });
  // @ts-expect-error runId and url are mutually exclusive
  await front.timeline({ runId: '1', url: 'api/timeline/1' });
}
void checkFrontTypes;
`;

const VITE_EXAMPLE = `
import { DEFAULT_VEHICLE_SIL_GUI_TARGET, vehicleSilViteProxy } from '@vehicle-sil/gui-client/vite';
import type { VehicleSilViteProxyMap } from '@vehicle-sil/gui-client/vite';
const proxyDefault: VehicleSilViteProxyMap = vehicleSilViteProxy();
const proxyCustom: VehicleSilViteProxyMap = vehicleSilViteProxy({
  target: DEFAULT_VEHICLE_SIL_GUI_TARGET,
  changeOrigin: true,
});
void [proxyDefault, proxyCustom];
`;

const PANEL_EXAMPLE = `
import {
  createPanelVariableHandle,
  definePanel,
  mountPanel,
} from '@vehicle-sil/gui-client/panel';
import type {
  DashboardPanelProps,
  DefinePanelResult,
  PanelContext,
  PanelVariableHandle,
  PanelVariableSnapshot,
} from '@vehicle-sil/gui-client/panel';
interface GaugeOptions extends Record<string, unknown> {
  label?: string;
}
const def: DefinePanelResult = definePanel<GaugeOptions>('example-gauge-panel', (ctx: PanelContext<GaugeOptions>) => {
  const handle: PanelVariableHandle | null = ctx.variable(0);
  if (handle) {
    const snap: PanelVariableSnapshot = handle.get();
    const label: string | null = snap.enum_label;
    const displayLabel: string | null = snap.display_enum_label;
    const count: number = snap.items.length;
    const problem: string | null = snap.problem?.message ?? null;
    void [label, displayLabel, count, problem, handle.write(1), handle.writeLatest(2)];
  }
  ctx.onCleanup(() => undefined);
});
void [def, createPanelVariableHandle, mountPanel, null as unknown as DashboardPanelProps<GaugeOptions>];
`;

const STANDALONE_PANEL_DTS_EXAMPLE = `
import type { Front, VariableView, WriteResult } from '@vehicle-sil/gui-client';
import type {
  PanelContext,
  PanelFront,
  PanelFrontVariable,
  PanelVariableAvailability,
  PanelVariableHandle,
  PanelVariableView,
  PanelWriteResult,
} from './standalone-panel.js';
declare const realFront: Front;
const panelFront: PanelFront = realFront;
const panelVar: PanelFrontVariable = realFront.variable('Engine.rpm');
const panelView: PanelVariableView = panelVar.get();
const realView: VariableView = realFront.variable('Engine.rpm').get();
const panelViewFromReal: PanelVariableView = realView;
const exactAvailability: VariableView['availability'] = panelView.availability;
const panelAvailability: PanelVariableAvailability = realView.availability;
declare const realWriteResult: WriteResult;
const panelWriteResult: PanelWriteResult = realWriteResult;
declare const ctx: PanelContext;
const handle: PanelVariableHandle | null = ctx.variable(0);
void [
  panelFront,
  panelVar,
  panelView,
  panelViewFromReal,
  exactAvailability,
  panelAvailability,
  panelWriteResult,
  handle,
];
`;

const EMPTY_MODULE =
  '// Runtime no-op module for type-only framework adapter entry points (./react, ./vue, ./svelte).\nexport {};\n';

const ELEMENTS_CSS_DTS =
  '// Side-effect stylesheet entry for @vehicle-sil/gui-client/elements.css.\nexport {};\n';

const ALL_CONTRACTS_DTS = `// Single source of truth combining all 21 vsil-* parts and <vehicle-sil-timeline>.
import type { VsilElementContracts } from '../elements/contracts.js';
import type { VehicleSilTimelineContract } from '../../timeline/vehicle-sil-timeline.js';

/** Combined contract map for all 22 vehicle-sil custom elements. */
export type AllElementContracts = VsilElementContracts & VehicleSilTimelineContract;

/** Per-key union of HTML attributes and JS properties (\`| undefined\` included for \`--exactOptionalPropertyTypes\`). */
export type MergeBindings<A, P> = {
  [K in keyof A | keyof P]?:
    | (K extends keyof A ? A[K] : never)
    | (K extends keyof P ? P[K] : never)
    | undefined;
};

/** Converts kebab-case event names (e.g. 'vsil-write-result') to camelCase ('vsilWriteResult'). */
export type CamelCase<S extends string> = S extends \`\${infer Head}-\${infer Tail}\`
  ? \`\${Head}\${Capitalize<CamelCase<Tail>>}\`
  : S;
`;

const REACT_DTS = `// React 18 & 19 JSX intrinsic element types derived from AllElementContracts.
// React 19 delegates lowercase \`on<event>\` props directly via addEventListener (use \`onload\`/\`onerror\`,
// or \`ref\` + \`addEventListener\` across React 18 and 19).
import type { DetailedHTMLProps, HTMLAttributes } from 'react';
import type { AllElementContracts, MergeBindings } from './all-contracts.js';

export type ReactEventProps<E> = {
  [K in keyof E & string as \`on\${K}\`]?: ((event: E[K]) => void) | undefined;
};

// Omit React's PascalCase synthetic handlers (e.g. onLoad/onError) for custom events declared on the element:
// React 19 intercepts PascalCase onLoad/onError as synthetic events that never fire for custom element CustomEvents.
type ReactSyntheticConflicts<E> = {
  [K in keyof E & string as \`on\${Capitalize<K>}\`]?: never;
};

export type ReactElementProps<C extends AllElementContracts[keyof AllElementContracts]> = Omit<
  DetailedHTMLProps<HTMLAttributes<C['element']>, C['element']>,
  | keyof MergeBindings<C['attrs'], C['props']>
  | keyof ReactEventProps<C['events']>
  | keyof ReactSyntheticConflicts<C['events']>
> &
  MergeBindings<C['attrs'], C['props']> &
  ReactEventProps<C['events']> &
  ReactSyntheticConflicts<C['events']>;

export type VehicleSilReactIntrinsicElements = {
  [Tag in keyof AllElementContracts]: ReactElementProps<AllElementContracts[Tag]>;
};

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements extends VehicleSilReactIntrinsicElements {}
  }
}

declare global {
  namespace JSX {
    interface IntrinsicElements extends VehicleSilReactIntrinsicElements {}
  }
}
`;

const VUE_DTS = `// Vue 3 GlobalComponents types derived from AllElementContracts.
import type {
  AllowedComponentProps,
  ComponentCustomProps,
  HTMLAttributes,
  VNodeProps,
} from 'vue';
import type { AllElementContracts, CamelCase, MergeBindings } from './all-contracts.js';

export type VueEventProps<E> = {
  [K in keyof E & string as \`on\${Capitalize<K>}\`]?: ((event: E[K]) => void) | undefined;
} & {
  [K in keyof E & string as \`on\${Capitalize<CamelCase<K>>}\`]?: ((event: E[K]) => void) | undefined;
};

export type VueElementProps<C extends AllElementContracts[keyof AllElementContracts]> = Omit<
  HTMLAttributes,
  keyof MergeBindings<C['attrs'], C['props']> | keyof VueEventProps<C['events']>
> &
  MergeBindings<C['attrs'], C['props']> &
  VueEventProps<C['events']>;

export type VehicleSilVueGlobalComponents = {
  [Tag in keyof AllElementContracts]: new () => {
    $el: AllElementContracts[Tag]['element'];
    $props: AllowedComponentProps &
      ComponentCustomProps &
      VNodeProps &
      VueElementProps<AllElementContracts[Tag]>;
  };
};

declare module 'vue' {
  export interface GlobalComponents extends VehicleSilVueGlobalComponents {}
}
`;

const SVELTE_DTS = `// Svelte 5 HTML element types derived from AllElementContracts.
import type { HTMLAttributes } from 'svelte/elements';
import type { AllElementContracts, MergeBindings } from './all-contracts.js';

export type SvelteEventProps<E> = {
  [K in keyof E & string as \`on\${K}\`]?: ((event: E[K]) => void) | undefined;
};

export type SvelteElementProps<C extends AllElementContracts[keyof AllElementContracts]> = Omit<
  HTMLAttributes<C['element']>,
  keyof MergeBindings<C['attrs'], C['props']> | keyof SvelteEventProps<C['events']>
> &
  MergeBindings<C['attrs'], C['props']> &
  SvelteEventProps<C['events']>;

export type VehicleSilSvelteElements = {
  [Tag in keyof AllElementContracts]: SvelteElementProps<AllElementContracts[Tag]>;
};

declare module 'svelte/elements' {
  export interface SvelteHTMLElements extends VehicleSilSvelteElements {}
}
`;
const fromWeb = createRequire(join(WEB, 'package.json'));

const USAGE = `usage: node gui/client/pack.mjs [--out <dir>] [--version <x.y.z>]

Makes the client library an npm package: <out>/vehicle-sil-gui-client-<version>.tgz (default out:
build/gui-client; default version: that of gui/server/pyproject.toml), then installs it there and checks it:
Node imports it, and the TypeScript example of examples/gui_starter/README.md (and of README.ja.md) type-checks
against it with the module resolutions nodenext and bundler. Uses esbuild and TypeScript from gui/web/node_modules (npm ci there).
Exit codes: 0 made, 1 failed (the message says where), 2 usage error.`;

function usage(message) {
  console.error(`pack-client: error: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

function fail(message) {
  console.error(`pack-client: FAILED: ${message}`);
  process.exit(1);
}

function options(argv) {
  const out = { out: join(REPOSITORY, 'build', 'gui-client'), version: null };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name === '--help' || name === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (name === '--out' || name === '--version') {
      const value = argv[++i];
      if (value === undefined) usage(`${name} needs a value`);
      out[name.slice(2)] = name === '--out' ? resolve(value) : value;
    } else {
      usage(`unknown argument ${name}`);
    }
  }
  if (out.version !== null && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(out.version)) {
    usage(`--version ${out.version}: write a version such as 1.2.3`);
  }
  return out;
}

/** The version of the GUI server (gui/server/pyproject.toml): the library goes out with it. */
function serverVersion() {
  const text = readFileSync(join(REPOSITORY, 'gui', 'server', 'pyproject.toml'), 'utf8');
  const match = /^version\s*=\s*"([^"]+)"/m.exec(text);
  if (!match) fail('no version = "..." in gui/server/pyproject.toml');
  return match[1];
}

function node(script, args, cwd, what = null) {
  try {
    return execFileSync(process.execPath, [script, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (error) {
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim();
    fail(`${what ? `${what}: ` : ''}${relative(REPOSITORY, script)} ${args.join(' ')}\n${output}`);
  }
}

function nodeAsync(script, args, cwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [script, ...args],
      { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const output = `${stdout ?? ''}${stderr ?? ''}`.trim();
          rejectPromise(new Error(output || error.message));
        } else {
          resolvePromise(stdout);
        }
      },
    );
  });
}

/** tsc writes the specifiers as written ('./client'); Node and moduleResolution nodenext need './client.js'. */
function addExtensions(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      addExtensions(path);
    } else if (entry.name.endsWith('.d.ts')) {
      const text = readFileSync(path, 'utf8').replace(
        /(\bfrom\s+|\bimport\(\s*)(['"])(\.{1,2}\/[^'"]+?)(?<!\.js)\2/g,
        '$1$2$3.js$2',
      );
      writeFileSync(path, text);
    }
  }
}

/**
 * Every ```ts example of the starter's README, English and Japanese (the Japanese page has its own comments, so both
 * are checked), except those that import from '@angular/' (they need Angular). Each is {what, code}: `what` names the block.
 */
function readmeExamples() {
  const examples = [];
  for (const name of ['README.md', 'README.ja.md']) {
    const path = join(REPOSITORY, 'examples', 'gui_starter', name);
    if (!existsSync(path)) continue;
    const blocks = [...readFileSync(path, 'utf8').matchAll(/```ts\n([\s\S]*?)```/g)];
    if (blocks.length === 0)
      fail(`examples/gui_starter/${name} has no \`\`\`ts example to check the types with`);
    blocks.forEach((block, index) => {
      if (block[1].includes("'@angular/")) return;
      examples.push({
        what: `examples/gui_starter/${name}, \`\`\`ts block ${index + 1}`,
        code: block[1],
      });
    });
  }
  if (examples.length === 0) fail('examples/gui_starter/README.md is missing');
  return examples;
}

const REPO_WEB_BASE = 'https://github.com/rahanahu/vehicle-sil';

/**
 * Stages a README into the npm package directory, rewriting repo-relative `../` links to absolute GitHub URLs so
 * readers on npm or from an unpacked `.tgz` never hit broken links outside `package/`. Local links (`README.ja.md`,
 * `README.md`, `#anchors`) stay relative.
 */
function stageReadme(filename, packageDir) {
  const source = readFileSync(join(CLIENT, filename), 'utf8');
  let fence = false;
  const rewritten = source
    .split('\n')
    .map((line) => {
      if (line.trimStart().startsWith('```')) {
        fence = !fence;
        return line;
      }
      if (fence) return line;
      return line.replace(/\]\(((?:\.\.\/)+[^)\s]+)\)/g, (_match, target) => {
        const hashIdx = target.indexOf('#');
        const rawPath = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
        const hash = hashIdx >= 0 ? target.slice(hashIdx) : '';
        const abs = resolve(CLIENT, rawPath);
        const rel = relative(REPOSITORY, abs).replaceAll('\\', '/');
        if (!rel || rel.startsWith('..') || !existsSync(abs)) {
          fail(`${filename}: relative link '${target}' cannot be resolved inside the repository`);
        }
        const kind = statSync(abs).isDirectory() || rawPath.endsWith('/') ? 'tree' : 'blob';
        return `](${REPO_WEB_BASE}/${kind}/main/${rel.replace(/\/$/, '')}${hash})`;
      });
    })
    .join('\n');
  let checkFence = false;
  for (const line of rewritten.split('\n')) {
    if (line.trimStart().startsWith('```')) {
      checkFence = !checkFence;
      continue;
    }
    if (!checkFence && /\]\(\.\.\//.test(line)) {
      fail(
        `${filename}: staged package README still contains a '../' relative link: ${line.trim()}`,
      );
    }
  }
  writeFileSync(join(packageDir, filename), rewritten);
}

/**
 * The ```ts examples in gui/client/README.md and README.ja.md that should stay aligned with the package types:
 * Recipes 5 & 7 and the Parts section.
 */
function clientReadmeExamples() {
  const examples = [];
  for (const name of ['README.md', 'README.ja.md']) {
    const text = readFileSync(join(CLIENT, name), 'utf8');
    const sections = [
      { label: 'Recipe 5 (front.variables)', re: /^### 5\./m },
      { label: 'Recipe 7 (CAN history query)', re: /^### 7\./m },
    ];
    for (const { label, re } of sections) {
      const heading = re.exec(text);
      if (!heading) fail(`gui/client/${name} has no "${label}" section`);
      const match = /```ts\n([\s\S]*?)```/.exec(text.slice(heading.index));
      if (!match) fail(`gui/client/${name} ${label} has no \`\`\`ts example to check`);
      examples.push({ what: `gui/client/${name}, ${label}`, code: match[1] });
    }
  }
  const enText = readFileSync(join(CLIENT, 'README.md'), 'utf8');
  const parts = /^## Parts \(custom elements\)$/m.exec(enText);
  if (!parts) fail('gui/client/README.md has no "## Parts (custom elements)" section');
  const partsMatch = /```ts\n([\s\S]*?)```/.exec(enText.slice(parts.index));
  if (!partsMatch) fail('the parts section of gui/client/README.md has no ```ts example to check');
  examples.push({
    what: 'gui/client/README.md, "## Parts (custom elements)" ```ts block',
    code: partsMatch[1],
  });
  return examples;
}

function fmtSec(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Installs the package as a user would (node_modules/@vehicle-sil/gui-client) and uses it. */
async function check(packageDir, checkDir, tsc) {
  rmSync(checkDir, { recursive: true, force: true });
  cpSync(packageDir, join(checkDir, 'node_modules', ...NAME.split('/')), { recursive: true });
  cpSync(join(packageDir, 'dist', 'panel.d.ts'), join(checkDir, 'standalone-panel.d.ts'));
  writeFileSync(join(checkDir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const examples = readmeExamples();
  const others = [
    { what: 'gui/client/pack.mjs (TIMELINE_EXAMPLE)', code: TIMELINE_EXAMPLE },
    { what: 'gui/client/pack.mjs (ELEMENTS_EXAMPLE)', code: ELEMENTS_EXAMPLE },
    { what: 'gui/client/pack.mjs (FRONT_TYPES_EXAMPLE)', code: FRONT_TYPES_EXAMPLE },
    { what: 'gui/client/pack.mjs (VITE_EXAMPLE)', code: VITE_EXAMPLE },
    { what: 'gui/client/pack.mjs (PANEL_EXAMPLE)', code: PANEL_EXAMPLE },
    {
      what: 'gui/client/pack.mjs (STANDALONE_PANEL_DTS_EXAMPLE)',
      code: STANDALONE_PANEL_DTS_EXAMPLE,
    },
    ...clientReadmeExamples(),
  ];
  const blocks = [...examples, ...others];
  const fileNames = [];
  const labelByFile = new Map();
  blocks.forEach(({ what, code }, index) => {
    const fileName = `example-${index}.ts`;
    fileNames.push(fileName);
    labelByFile.set(fileName, what);
    writeFileSync(join(checkDir, fileName), `export {};\n${code}`);
  });
  const base = {
    strict: true,
    noEmit: true,
    skipLibCheck: false, // the .d.ts of the package are checked too
    target: 'ES2022',
    lib: ['ES2022', 'DOM'],
    types: [],
  };
  const modes = [
    ['nodenext', { module: 'nodenext', moduleResolution: 'nodenext' }],
    ['bundler', { module: 'preserve', moduleResolution: 'bundler' }],
  ];
  const tTsc = performance.now();
  const modeConfigs = modes.map(([mode, settings]) => {
    const config = join(checkDir, `tsconfig.${mode}.json`);
    writeFileSync(
      config,
      JSON.stringify({ compilerOptions: { ...base, ...settings }, files: fileNames }),
    );
    return { mode, config };
  });
  const results = await Promise.allSettled(
    modeConfigs.map(({ config }) => nodeAsync(tsc, ['-p', config], checkDir)),
  );
  const failures = [];
  for (let i = 0; i < results.length; i++) {
    const res = results[i];
    if (res.status === 'rejected') {
      const { mode, config } = modeConfigs[i];
      const raw = res.reason instanceof Error ? res.reason.message : String(res.reason);
      const attributed = raw.replace(/\b(example-\d+\.ts)\b/g, (match) => {
        const label = labelByFile.get(match);
        return label ? `${match} [${label}]` : match;
      });
      failures.push(`${mode} (${relative(REPOSITORY, tsc)} -p ${config}):\n${attributed}`);
    }
  }
  if (failures.length > 0) {
    fail(failures.join('\n\n'));
  }
  // Verify the published tsconfig.json snippet in distributed panel.d.ts against a realistic
  // tools/current/client/ layout and the official zero-build rpm-bar.js panel via `tsc --noEmit --checkJs`.
  const panelDtsText = readFileSync(join(packageDir, 'dist', 'panel.d.ts'), 'utf8');
  const tsconfigLines = [];
  let inTsconfig = false;
  for (const line of panelDtsText.split('\n')) {
    if (!inTsconfig) {
      if (line === '//   {') {
        inTsconfig = true;
        tsconfigLines.push('{');
      }
      continue;
    }
    if (!line.startsWith('//   ')) break;
    tsconfigLines.push(line.slice('//   '.length));
    if (line === '//   }') break;
  }
  if (tsconfigLines.length === 0) {
    fail('dist/panel.d.ts has no published tsconfig.json example');
  }
  const consumerDir = join(checkDir, 'zero-build-panel-consumer');
  const consumerClientDir = join(consumerDir, 'tools', 'current', 'client');
  const consumerPanelsDir = join(consumerDir, 'panels');
  mkdirSync(consumerClientDir, { recursive: true });
  mkdirSync(consumerPanelsDir, { recursive: true });
  cpSync(join(packageDir, 'dist', 'panel.d.ts'), join(consumerClientDir, 'panel.d.ts'));
  cpSync(
    join(packageDir, 'dist', 'index.js'),
    join(consumerClientDir, 'vehicle-sil-gui-client.mjs'),
  );
  cpSync(
    join(packageDir, 'dist', 'elements.js'),
    join(consumerClientDir, 'vehicle-sil-gui-elements.mjs'),
  );
  cpSync(
    join(packageDir, 'dist', 'vehicle-sil-elements.css'),
    join(consumerClientDir, 'vehicle-sil-elements.css'),
  );
  writeFileSync(join(consumerDir, 'tsconfig.json'), `${tsconfigLines.join('\n')}\n`);
  cpSync(
    join(REPOSITORY, 'examples', 'ecu_main', 'panels', 'rpm-bar.js'),
    join(consumerPanelsDir, 'rpm-bar.js'),
  );
  writeFileSync(
    join(consumerPanelsDir, 'availability-check.js'),
    `/** @typedef {import('/vsil/panel.d.ts').PanelContext} PanelContext */\n` +
      `/** @typedef {import('/vsil/panel.d.ts').PanelVariableAvailability} PanelVariableAvailability */\n` +
      `import { definePanel } from '/vsil/vehicle-sil-gui-client.mjs';\n` +
      `definePanel('availability-check', {\n` +
      `  styles: 'availability-check .body { display: block; }',\n` +
      `  /** @param {PanelContext} ctx */\n` +
      `  mount(ctx) {\n` +
      `    const root = document.createElement('div');\n` +
      `    root.className = 'body';\n` +
      `    ctx.host.append(root);\n` +
      `    const handle = ctx.variable(0);\n` +
      `    if (!handle) return;\n` +
      `    /** @type {PanelVariableAvailability} */\n` +
      `    const availability = handle.get().view.availability;\n` +
      `    root.textContent = availability;\n` +
      `  },\n` +
      `});\n`,
  );
  node(
    tsc,
    ['--noEmit', '--checkJs'],
    consumerDir,
    'zero-build panel consumer (dist/panel.d.ts tsconfig example + examples/ecu_main/panels/rpm-bar.js)',
  );
  const tscMs = performance.now() - tTsc;
  const tProbe = performance.now();
  const probe =
    `const m = await import('${NAME}');` +
    "for (const name of ['createClient', 'takeToken', 'WriteError', 'parseServerUrl', 'createMomentary', 'bindMomentary', 'caseOptionsFor', 'checkSelectionGuidance', 'buildScenarioParamRows', 'parseScenarioParamText', 'parseBusGateVariable', 'computeBusGateState', 'busGateWritesForMode', 'discoverPeerBusGates', 'discoverBusGateNetworks']) " +
    "if (typeof m[name] !== 'function') throw new Error('not exported: ' + name);" +
    // Without a DOM the element's file defines only its functions that need none.
    `const tl = await import('${NAME}/timeline');` +
    "for (const name of ['readTimeline', 'buildModel', 'modelMetadata', 'valueAt', 'decodeJ1939Id', 'filterCanFrames', 'filterEcuEvents']) " +
    "if (typeof tl[name] !== 'function') throw new Error('timeline not exported: ' + name);" +
    "if (typeof tl.TIMELINE_MESSAGES !== 'object' || tl.TIMELINE_MESSAGES === null) throw new Error('timeline not exported: TIMELINE_MESSAGES');" +
    "if (typeof globalThis.VehicleSilTimeline?.readTimeline !== 'function') throw new Error('timeline: no VehicleSilTimeline');" +
    "const parsed = tl.readTimeline({ vehicle_sil_timeline: 2, recorded_to_ms: 100, scenario: null, variables: [{ name: 'Body.speed', type: 'real' }], steps: [], series: [{ variable: 'Body.speed', source: 'sampled', encoding: 'changes', columns: ['at_ms', 'value'], points: [[0, 10], [100, 20]] }] });" +
    "if (!parsed.timeline) throw new Error('timeline readTimeline failed: ' + parsed.error);" +
    'const model = tl.buildModel(parsed.timeline);' +
    'const sample = tl.valueAt(model.vars[0]?.sampled, 50, model.recordedTo);' +
    "if (sample?.value !== 10) throw new Error('timeline valueAt unexpected: ' + JSON.stringify(sample));" +
    `const tlMjs = (await import('node:fs')).readFileSync(${JSON.stringify(join('node_modules', ...NAME.split('/'), 'timeline', 'vehicle-sil-timeline.mjs'))}, 'utf8');` +
    "if (/\\bmodule\\.exports\\b/.test(tlMjs)) throw new Error('timeline ESM bundle must not contain module.exports');" +
    // Type-only framework adapter entries resolve to a no-op ES module in Node and bundlers.
    `for (const sub of ['react', 'vue', 'svelte']) await import('${NAME}/' + sub);` +
    // Vite proxy helper has zero runtime dependencies and works in Node.
    `const viteMod = await import('${NAME}/vite');` +
    "if (typeof viteMod.vehicleSilViteProxy !== 'function') throw new Error('vite not exported: vehicleSilViteProxy');" +
    "const px = viteMod.vehicleSilViteProxy('ws://127.0.0.1:9000');" +
    "if (px['/ws']?.ws !== true || px['/api']?.target !== 'http://127.0.0.1:9000') throw new Error('vite proxy unexpected');" +
    // Custom panel SDK loads cleanly in Node without DOM globals.
    `const panelMod = await import('${NAME}/panel');` +
    "for (const name of ['definePanel', 'mountPanel', 'createPanelVariableHandle']) " +
    "if (typeof panelMod[name] !== 'function') throw new Error('panel not exported: ' + name);" +
    "for (const name of ['definePanel', 'mountPanel', 'createPanelVariableHandle', 'setUiText']) " +
    "if (typeof m[name] !== 'function') throw new Error('main entry not exported: ' + name);" +
    // The parts need a DOM, so Node does not load them: the main entry must not pull them in, and the parts must not
    // carry a copy of the main entry (two copies would make two connections).
    "const fs = await import('node:fs');" +
    `const dist = ${JSON.stringify(join('node_modules', ...NAME.split('/'), 'dist'))};` +
    "if (fs.readFileSync(dist + '/index.js', 'utf8').includes('vsil-status')) throw new Error('the main entry contains the parts');" +
    "const parts = fs.readFileSync(dist + '/elements.js', 'utf8');" +
    "if (!/from\\s*[\"']\\.\\/index\\.js[\"']/.test(parts)) throw new Error('the parts do not import the main entry');" +
    "if (parts.includes('class ActionError')) throw new Error('the parts carry a copy of the main entry');";
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: checkDir,
      stdio: 'pipe',
    });
  } catch (error) {
    fail(`importing ${NAME} with Node: ${String(error.stderr ?? error).trim()}`);
  }
  const probeMs = performance.now() - tProbe;
  return { tscMs, probeMs };
}

async function main() {
  const args = options(process.argv.slice(2));
  const version = args.version ?? serverVersion();
  const packageDir = join(args.out, 'package');
  rmSync(packageDir, { recursive: true, force: true });
  mkdirSync(packageDir, { recursive: true });

  const tBuild = performance.now();
  const esbuild = fromWeb('esbuild');
  esbuild.buildSync({
    entryPoints: [join(CLIENT, 'src', 'index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    outfile: join(packageDir, 'dist', 'index.js'),
    logLevel: 'error',
  });
  // The parts import the main entry (dist/index.js) instead of copying it: the page's connection is that one's state.
  await buildElements(join(packageDir, 'dist', 'elements.js'), './index.js');
  esbuild.buildSync({
    entryPoints: [join(CLIENT, 'src', 'vite.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    outfile: join(packageDir, 'dist', 'vite.js'),
    logLevel: 'error',
  });
  esbuild.buildSync({
    entryPoints: [join(CLIENT, 'src', 'panel.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    outfile: join(packageDir, 'dist', 'panel.js'),
    logLevel: 'error',
  });
  writeFileSync(join(packageDir, 'dist', 'empty.js'), EMPTY_MODULE);
  const tsc = fromWeb.resolve('typescript/bin/tsc');
  const types = join(packageDir, 'types');
  node(tsc, ['-p', join(CLIENT, 'tsconfig.package.json'), '--declarationDir', types], CLIENT);
  addExtensions(types);
  writeFileSync(join(types, 'elements-css.d.ts'), ELEMENTS_CSS_DTS);
  const frameworksDir = join(types, 'frameworks');
  mkdirSync(frameworksDir, { recursive: true });
  writeFileSync(join(frameworksDir, 'all-contracts.d.ts'), ALL_CONTRACTS_DTS);
  writeFileSync(join(frameworksDir, 'react.d.ts'), REACT_DTS);
  writeFileSync(join(frameworksDir, 'vue.d.ts'), VUE_DTS);
  writeFileSync(join(frameworksDir, 'svelte.d.ts'), SVELTE_DTS);
  mkdirSync(join(packageDir, 'timeline'));
  writeFileSync(
    join(packageDir, 'timeline', 'vehicle-sil-timeline.js'),
    await buildTimelineBundle(),
  );
  cpSync(
    join(TIMELINE, 'vehicle-sil-timeline.d.ts'),
    join(packageDir, 'timeline', 'vehicle-sil-timeline.d.ts'),
  );
  // Pure ES module bundle for @vehicle-sil/gui-client/timeline (no CommonJS / module.exports).
  await buildTimelineEsm(join(packageDir, 'timeline', 'vehicle-sil-timeline.mjs'));

  const manifest = {
    name: NAME,
    version,
    description:
      'Client library of the vehicle-sil GUI server: connection, run and time control, ECU variables. No dependencies; browser and Node.',
    license: 'MIT',
    // npm checks it against the repository that published the package (provenance of trusted publishing).
    repository: {
      type: 'git',
      url: 'git+https://github.com/rahanahu/vehicle-sil.git',
      directory: 'gui/client',
    },
    type: 'module',
    exports: {
      '.': { types: './types/index.d.ts', default: './dist/index.js' },
      './elements': { types: './types/elements/index.d.ts', default: './dist/elements.js' },
      './elements.css': {
        types: './types/elements-css.d.ts',
        style: './dist/vehicle-sil-elements.css',
        default: './dist/vehicle-sil-elements.css',
      },
      './panel': { types: './types/panel.d.ts', default: './dist/panel.js' },
      './vite': { types: './types/vite.d.ts', default: './dist/vite.js' },
      './timeline': {
        types: './timeline/vehicle-sil-timeline.d.ts',
        default: './timeline/vehicle-sil-timeline.mjs',
      },
      './react': { types: './types/frameworks/react.d.ts', default: './dist/empty.js' },
      './vue': { types: './types/frameworks/vue.d.ts', default: './dist/empty.js' },
      './svelte': { types: './types/frameworks/svelte.d.ts', default: './dist/empty.js' },
    },
    types: './types/index.d.ts',
    // Importing the timeline or the parts defines elements: a bundler must keep that import.
    sideEffects: [
      './dist/elements.js',
      './dist/vehicle-sil-elements.css',
      './timeline/vehicle-sil-timeline.js',
      './timeline/vehicle-sil-timeline.mjs',
    ],
    files: ['dist', 'types', 'timeline', 'README.ja.md'],
    engines: { node: '>=22' },
  };
  writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  stageReadme('README.md', packageDir);
  // README.md links to the Japanese edition, so it goes along.
  stageReadme('README.ja.md', packageDir);
  cpSync(join(REPOSITORY, 'LICENSE'), join(packageDir, 'LICENSE'));
  const buildMs = performance.now() - tBuild;

  const checkDir = join(args.out, 'check');
  const { tscMs, probeMs } = await check(packageDir, checkDir, tsc);
  rmSync(checkDir, { recursive: true, force: true });

  const tPack = performance.now();
  const npm = process.env['npm_execpath'];
  const packArgs = ['pack', '--json', '--pack-destination', args.out];
  let packed;
  try {
    const output = npm
      ? execFileSync(process.execPath, [npm, ...packArgs], { cwd: packageDir, encoding: 'utf8' })
      : execFileSync('npm', packArgs, {
          cwd: packageDir,
          encoding: 'utf8',
          shell: process.platform === 'win32',
        });
    packed = JSON.parse(output)[0];
  } catch (error) {
    fail(`npm pack: ${String(error.stderr ?? error).trim()}`);
  }
  const files = packed.files.map((f) => f.path);
  for (const needed of [
    'package.json',
    'README.md',
    'README.ja.md',
    'LICENSE',
    'dist/index.js',
    'dist/elements.js',
    'dist/vehicle-sil-elements.css',
    'dist/panel.js',
    'dist/panel.d.ts',
    'dist/vite.js',
    'dist/empty.js',
    'types/index.d.ts',
    'types/panel.d.ts',
    'types/vite.d.ts',
    'types/elements/index.d.ts',
    'types/elements/contracts.d.ts',
    'types/elements-css.d.ts',
    'types/frameworks/all-contracts.d.ts',
    'types/frameworks/react.d.ts',
    'types/frameworks/vue.d.ts',
    'types/frameworks/svelte.d.ts',
    'timeline/vehicle-sil-timeline.js',
    'timeline/vehicle-sil-timeline.mjs',
    'timeline/vehicle-sil-timeline.d.ts',
  ]) {
    if (!files.includes(needed)) fail(`the package has no ${needed}`);
  }
  const packMs = performance.now() - tPack;
  const tgz = join(args.out, packed.filename);
  console.log(
    `pack-client: ${relative(process.cwd(), tgz)} (${NAME} ${version}, ${files.length} files; ` +
      `Node + nodenext/bundler checked; build ${fmtSec(buildMs)}, tsc ${fmtSec(tscMs)}, probe ${fmtSec(probeMs)}, pack ${fmtSec(packMs)})`,
  );
}

await main();
