// Makes the client library a .tgz that npm can install. It ships with the release, and .github/workflows/publish-npm.yml
// puts that same file on the npm registry when the release is published.
// Run `npm run pack:client` in gui/web (it borrows esbuild and TypeScript from gui/web/node_modules; no new dependency).
//
//   node ../client/pack.mjs [--out <dir>] [--version <x.y.z>]
//
// Contents: dist/ (the 8 common-chunk ESM entrypoints `vehicle-sil-gui-{client,ui,can,low,protocol,elements,panel}.mjs`,
// `vite.mjs`, `chunks/chunk-*.mjs`, `empty.mjs`, `vehicle-sil-elements.css`, `panel.d.ts`), types/ (.d.ts), timeline/
// (`<vehicle-sil-timeline>` script, ESM module for @vehicle-sil/gui-client/timeline, and its .d.ts), package.json
// (exact 13 exports), README.md, README.ja.md, LICENSE.
// After packing, the exact current build's .tgz is installed into an external temporary directory (zero repo paths)
// and verified for exports, DOM-free & DOM strict TypeScript types (nodenext + bundler), runtime identity across import
// orders, README recipes, and standalone zero-build panel declarations.
// Exit codes: 0 made, 1 failed, 2 usage error.
import { execFile, execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  ALL_ENTRY_FILES,
  BROWSER_ENTRY_FILES,
  ELEMENTS_CSS_FILENAME,
  MANIFEST_FILENAME,
  PANEL_DTS_FILENAME,
  buildClient,
} from './build-client.mjs';
import { buildTimelineEsm, bundle as buildTimelineBundle } from '../timeline/build.mjs';
import {
  attributeDiagnostics,
  collectReadmeExamples,
  stageVanillaReadmeBlocks,
  summarizeInventory,
  verifyHtmlElementBlocks,
  verifyJsonAndFragmentBlocks,
  verifyNegativeMigrationBlocks,
  verifyZeroBuildJsBlocks,
} from './readme-examples.mjs';

const CLIENT = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = resolve(CLIENT, '../..');
const WEB = join(REPOSITORY, 'gui', 'web');
const NAME = '@vehicle-sil/gui-client';
const TIMELINE = join(REPOSITORY, 'gui', 'timeline');

const EXPECTED_EXPORTS = [
  '.',
  './ui',
  './can',
  './low',
  './protocol',
  './elements',
  './elements.css',
  './panel',
  './timeline',
  './vite',
  './react',
  './vue',
  './svelte',
];

const EXPECTED_ROOT_RUNTIME_EXPORTS = ['ActionError', 'connect', 'createFront', 'until', 'watch'];

/** DOM-free strict check covering `.`, `./low`, and `./protocol` under ES2023 + `types: []` (no DOM lib). */
const DOM_FREE_EXAMPLE = `
import { ActionError, connect, createFront, until, watch } from '@vehicle-sil/gui-client';
import type {
  Front,
  LaunchDraft,
  ManualInputs,
  RunHandle,
  RunInputLifetime,
  RunTarget,
  SpeedPreference,
  WriteValue,
} from '@vehicle-sil/gui-client';
import {
  ActionError as LowActionError,
  HttpError,
  WriteError,
  createClient,
  createFrontWithTransport,
  fetchTransport,
  getLowClient,
  parseServerUrl,
  takeToken,
  webSocketFactory,
} from '@vehicle-sil/gui-client/low';
import type { GuiClient, HttpTransport, SocketFactory } from '@vehicle-sil/gui-client/low';
import {
  PROTOCOL_VERSION,
  ProtocolError,
  buildCanExportsPath,
  normalizeCanMonitorRegistryUri,
  readAppInfo,
} from '@vehicle-sil/gui-client/protocol';
import type { AppInfo, ServerMessage } from '@vehicle-sil/gui-client/protocol';

declare const customHttp: HttpTransport;
declare const customSocket: SocketFactory;

async function checkDomFree(): Promise<void> {
  const f1: Front = await connect({ baseUrl: 'http://127.0.0.1:8765/', token: null, waitForSync: true });
  const f2: Front = createFront({ baseUrl: 'http://127.0.0.1:8765/', autoConnect: false });
  const f3: Front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:8765/',
    autoConnect: false,
    http: customHttp,
    socket: customSocket,
  });

  // Four screen helper factories live on Front
  const manual: ManualInputs = f1.createManualInputs();
  const speed: SpeedPreference = f1.createSpeedPreference();
  const draft: LaunchDraft = f1.createLaunchDraft({ preferredSpeed: speed.preferred });
  const lifetime: RunInputLifetime = f1.createRunInputLifetime();

  // Front.low must not exist on public Front types
  // @ts-expect-error Front.low was removed in favor of getLowClient(front) in @vehicle-sil/gui-client/low
  const forbiddenLow = f1.low;
  void forbiddenLow;

  // Subpath-only runtime helpers must not appear on root @vehicle-sil/gui-client types
  // @ts-expect-error setUiText is exported only from @vehicle-sil/gui-client/elements
  type NoRootSetUiText = typeof import('@vehicle-sil/gui-client').setUiText;
  // @ts-expect-error setReasonText is exported only from @vehicle-sil/gui-client/elements
  type NoRootSetReasonText = typeof import('@vehicle-sil/gui-client').setReasonText;
  // @ts-expect-error DEFAULT_UI_TEXT is exported only from @vehicle-sil/gui-client/elements
  type NoRootDefaultUiText = typeof import('@vehicle-sil/gui-client').DEFAULT_UI_TEXT;
  // @ts-expect-error definePanel is exported only from @vehicle-sil/gui-client/panel
  type NoRootDefinePanel = typeof import('@vehicle-sil/gui-client').definePanel;
  // @ts-expect-error toWaveformSegments is exported only from @vehicle-sil/gui-client/ui
  type NoRootToWaveformSegments = typeof import('@vehicle-sil/gui-client').toWaveformSegments;
  void (0 as unknown as [
    NoRootSetUiText?,
    NoRootSetReasonText?,
    NoRootDefaultUiText?,
    NoRootDefinePanel?,
    NoRootToWaveformSegments?,
  ]);

  // Transport injection must be rejected on root connect() and createFront()
  // @ts-expect-error http is not allowed on root connect(options)
  void connect({ baseUrl: 'http://127.0.0.1:8765/', http: customHttp });
  // @ts-expect-error socket is not allowed on root connect(options)
  void connect({ baseUrl: 'http://127.0.0.1:8765/', socket: customSocket });
  // @ts-expect-error http is not allowed on root connect(url, options)
  void connect('http://127.0.0.1:8765/', { http: customHttp });
  // @ts-expect-error socket is not allowed on root connect(url, options)
  void connect('http://127.0.0.1:8765/', { socket: customSocket });
  // @ts-expect-error http is not allowed on root createFront(options)
  void createFront({ baseUrl: 'http://127.0.0.1:8765/', http: customHttp });
  // @ts-expect-error socket is not allowed on root createFront(options)
  void createFront({ baseUrl: 'http://127.0.0.1:8765/', socket: customSocket });

  const low: GuiClient = getLowClient(f2);
  const standalone: GuiClient = createClient({
    baseUrl: 'http://127.0.0.1:8765/',
    http: customHttp,
    socket: customSocket,
  });
  const target: RunTarget | null = f1.status.get().target;
  const run: RunHandle | null = f1.run.current();
  const scalar: WriteValue = 42;
  const parsed = parseServerUrl('http://127.0.0.1:8765/#token=abc');
  // @ts-expect-error parseServerUrl accepts string only, not { href } objects
  void parseServerUrl({ href: 'http://127.0.0.1:8765/#token=abc' });
  const uri: string = normalizeCanMonitorRegistryUri(':8500');
  const exportPath: string = buildCanExportsPath('1');
  const appInfo: AppInfo = readAppInfo({
    vehicle_sil_gui: PROTOCOL_VERSION,
    version: '0.13.0',
    root: '.',
    initial_file: null,
    launcher: { usable: true, path: 'vehicle_sil_launch', features: [] },
    variables: { available: true, reason: null },
    limits: {},
  });
  await f1.canMonitor.status();
  await f1.timeline();
  await f1.timeline({ runId: '1' });
  await f1.timeline({ url: 'api/timeline/1' });
  // @ts-expect-error runId and url are mutually exclusive
  await f1.timeline({ runId: '1', url: 'api/timeline/1' });
  const stop = watch([f1.status], (s) => void s.link);
  stop();
  void [
    ActionError,
    LowActionError,
    HttpError,
    WriteError,
    ProtocolError,
    until,
    fetchTransport,
    takeToken,
    webSocketFactory,
    manual,
    speed,
    draft,
    lifetime,
    f3,
    low,
    standalone,
    target,
    run,
    scalar,
    parsed,
    uri,
    exportPath,
    appInfo,
    null as unknown as ServerMessage,
  ];
}
void checkDomFree;
`;

/** Strict DOM consumer covering `.`, `./ui`, `./can`, `./low`, `./protocol`, `./elements`, `./panel`, `./timeline`, `./vite`. */
const DOM_SUBPATHS_EXAMPLE = `
import { ActionError, connect } from '@vehicle-sil/gui-client';
import type { Front } from '@vehicle-sil/gui-client';
import {
  bindActionButton,
  bindMomentary,
  bindNumberInput,
  busGateWritesForMode,
  caseOptionsFor,
  computeBusGateState,
  createBusGates,
  createMomentary,
  createPeerControlView,
  createPeerOpTracker,
  createVariableEditor,
  createWaveforms,
  parseBusGateVariable,
  toWaveformSegments,
} from '@vehicle-sil/gui-client/ui';
import type {
  ActionButtonCommitInfo,
  ActionButtonPin,
  ActionButtonScope,
  BindActionButtonOptions,
  BindNumberInputOptions,
  BusGateBindButtonOptions,
  BusGatesController,
  BusGateState,
  CaseOption,
  NumberInputInvalidDetail,
  PeerActionOutcome,
  PeerActionPin,
  PeerControlBindButtonOptions,
  PeerControlView,
  VariableEditor,
  WaveformGapKind,
  WaveformSegment,
  WaveformSegmentOptions,
  WaveformSegmentPoint,
  Waveforms,
} from '@vehicle-sil/gui-client/ui';
import {
  MAX_CAN_CODEC_DECODE_BATCH_ITEMS,
  createCanQueryController,
  createCanRowDecodeCache,
  decodeCanBatch,
  exportCan,
  matchesJ1939Pgn,
  matchesRawCanId,
} from '@vehicle-sil/gui-client/can';
import type {
  CanCodecDecodeBatchResponse,
  CanExportCreateResponse,
  CanQueryController,
  CanRowDecodeCache,
} from '@vehicle-sil/gui-client/can';
import { getLowClient } from '@vehicle-sil/gui-client/low';
import { PROTOCOL_VERSION } from '@vehicle-sil/gui-client/protocol';

async function checkDomSubpaths(): Promise<void> {
  const front: Front = await connect();
  const waves: Waveforms = createWaveforms(front);
  waves.setSignals(['Engine.engine.speed']);
  const segOpts: WaveformSegmentOptions = { fromMs: 0, booleanAsNumber: true };
  const segs: readonly WaveformSegment[] = toWaveformSegments(
    waves.series.get()[0]?.points ?? [],
    segOpts,
  );
  const segPt: WaveformSegmentPoint | undefined = segs[0]?.points[0];
  const segGap: WaveformGapKind | undefined = segs[0]?.gapBefore;
  void [segPt, segGap];
  const peerTracker = createPeerOpTracker(front);
  const peerView: PeerControlView = createPeerControlView(front, { tracker: peerTracker });
  const ownedPeerView: PeerControlView = createPeerControlView(front);
  const peerPin: PeerActionPin | null = peerView.captureAction('Engine');
  const peerPinValid: boolean = peerView.isActionCurrent(peerPin);
  const peerBindOpts: PeerControlBindButtonOptions = {
    peer: 'Engine',
    onResult: (outcome: PeerActionOutcome) => void outcome.ok,
  };
  const btn = document.createElement('button');
  btn.type = 'button';
  const unbindPeerBtn = ownedPeerView.bindButton(btn, peerBindOpts);
  void ownedPeerView.executeAction(peerPin);
  ownedPeerView.clearProblem('Engine');
  unbindPeerBtn();
  ownedPeerView.close();
  peerView.close();
  peerTracker.close();
  void peerPinValid;
  const busGates: BusGatesController = createBusGates(front);
  const busBindOpts: BusGateBindButtonOptions = {
    peer: 'Engine',
    network: 'CAN1',
    mode: 'rx-cut',
  };
  const unbindBusBtn = busGates.bindButton(btn, busBindOpts);
  unbindBusBtn();
  busGates.close();
  const editor: VariableEditor = createVariableEditor(front, 'Engine.engine.throttle', { visible: true });
  const mom = createMomentary(front, 'Cab.cab.horn');
  const unbind = bindMomentary(mom, btn);
  const manual = front.createManualInputs();
  const actionScope: ActionButtonScope = 'same-run';
  const actionOpts: BindActionButtonOptions = {
    scope: actionScope,
    onCommit: (pin: ActionButtonPin, info: ActionButtonCommitInfo) => {
      void info.peerTarget;
      return front.run.stop({ target: pin.target });
    },
  };
  const unbindAction = bindActionButton(front, btn, actionOpts);
  const numForm = document.createElement('form');
  const numInput = document.createElement('input');
  const numSubmit = document.createElement('button');
  const numOpts: BindNumberInputOptions = {
    input: numInput,
    form: numForm,
    submit: numSubmit,
    manual,
    onInvalid: (detail: NumberInputInvalidDetail) => void detail.problem,
    onError: (err: ActionError) => void err.code,
  };
  const unbindNum = bindNumberInput(front, 'Engine.engine.throttle', numOpts);
  const parsedBus = parseBusGateVariable('ecu.bus.CAN1.rx');
  const busState: BusGateState = computeBusGateState(true, true, true, false);
  const busWrites = busGateWritesForMode('CAN1', 'rx-cut');
  const canQuery: CanQueryController = createCanQueryController(front);
  const decodeCache: CanRowDecodeCache = createCanRowDecodeCache();
  const decoded: CanCodecDecodeBatchResponse = await decodeCanBatch(front, { items: [] });
  const exported: CanExportCreateResponse = await exportCan(front, '1', { format: 'asc' });
  const low = getLowClient(front);
  const checked = await front.check();
  const cases: CaseOption[] = caseOptionsFor(checked.scenario, checked.variant);
  unbindAction();
  unbindNum();
  manual.close();
  unbind();
  mom.close();
  editor.close();
  waves.close();
  canQuery.dispose();
  decodeCache.dispose();
  void [
    ActionError,
    PROTOCOL_VERSION,
    MAX_CAN_CODEC_DECODE_BATCH_ITEMS,
    matchesRawCanId(0x123, false, '123'),
    matchesJ1939Pgn(0xff10, 'FF10', 'ff10'),
    parsedBus,
    busState,
    busWrites,
    decoded,
    exported,
    low,
    cases,
  ];
}
void checkDomSubpaths;
`;

/** A screen's use of the timeline element and headless helpers, type-checked against the package. */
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

const ALL_CONTRACTS_DTS = `// Single source of truth combining all vsil-* parts and <vehicle-sil-timeline>.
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
build/gui-client; default version: that of gui/server/pyproject.toml), then installs that exact .tgz into
an external temporary directory and checks exports, DOM-free and DOM strict TypeScript types (nodenext +
bundler), runtime identity across import orders, README examples, and standalone panel declarations.
Uses esbuild and TypeScript from gui/web/node_modules (npm ci there).
Exit codes: 0 made, 1 failed (the message says where), 2 usage error.`;

function usage(message) {
  console.error(`pack-client: error: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

class PackFailure extends Error {}

function fail(message) {
  throw new PackFailure(message);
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

function runNpmSync(args, cwd, what) {
  const npm = process.env['npm_execpath'];
  try {
    return npm && npm.endsWith('.js')
      ? execFileSync(process.execPath, [npm, ...args], {
          cwd,
          encoding: 'utf8',
          stdio: 'pipe',
        })
      : execFileSync('npm', args, {
          cwd,
          encoding: 'utf8',
          stdio: 'pipe',
          shell: process.platform === 'win32',
        });
  } catch (error) {
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim();
    fail(`${what}: ${output || error.message}`);
  }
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

const REPO_WEB_BASE = 'https://github.com/rahanahu/vehicle-sil';

/**
 * Stages a README into the npm package directory, rewriting repo-relative `../` links to absolute GitHub URLs.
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

function fmtSec(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function verifyInstalledManifest(installedPkgDir) {
  const pkg = JSON.parse(readFileSync(join(installedPkgDir, 'package.json'), 'utf8'));
  const exportKeys = Object.keys(pkg.exports ?? {});
  if (
    exportKeys.length !== EXPECTED_EXPORTS.length ||
    exportKeys.some((key, i) => key !== EXPECTED_EXPORTS[i])
  ) {
    fail(
      `installed package.json exports mismatch: got ${JSON.stringify(exportKeys)}, expected ${JSON.stringify(EXPECTED_EXPORTS)}`,
    );
  }
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (subpath.includes('*') || subpath.includes('internal') || subpath.includes('testing')) {
      fail(`forbidden export subpath in package.json: ${subpath}`);
    }
    if (typeof target !== 'object' || target === null) {
      fail(`export '${subpath}' must be an object with "types" first`);
    }
    const keys = Object.keys(target);
    if (keys[0] !== 'types') {
      fail(`export '${subpath}' must list "types" first, got ${JSON.stringify(keys)}`);
    }
    for (const relTarget of Object.values(target)) {
      if (typeof relTarget !== 'string' || !existsSync(join(installedPkgDir, relTarget))) {
        fail(`export '${subpath}' points to missing file '${relTarget}'`);
      }
    }
  }
}

function buildRuntimeProbe(order) {
  const imports =
    order === 'low-first'
      ? `const low = await import('${NAME}/low');\nconst root = await import('${NAME}');\n`
      : `const root = await import('${NAME}');\nconst low = await import('${NAME}/low');\n`;
  return `
${imports}
const ui = await import('${NAME}/ui');
const can = await import('${NAME}/can');
const protocol = await import('${NAME}/protocol');
const panelMod = await import('${NAME}/panel');
const viteMod = await import('${NAME}/vite');
const tl = await import('${NAME}/timeline');
for (const sub of ['react', 'vue', 'svelte']) await import('${NAME}/' + sub);

// 1. Exact 5 runtime keys on root '.'
const rootKeys = Object.keys(root).sort();
const expectedRoot = ${JSON.stringify(EXPECTED_ROOT_RUNTIME_EXPORTS)};
if (JSON.stringify(rootKeys) !== JSON.stringify(expectedRoot)) {
  throw new Error('root exports mismatch: got ' + JSON.stringify(rootKeys) + ', expected ' + JSON.stringify(expectedRoot));
}

// 2. Cross-entrypoint identity: ActionError === across '.' and './low'
if (root.ActionError !== low.ActionError) {
  throw new Error('ActionError class differs between root and ./low (order=${order})');
}

// 3. Front ownership: no front.low property, getLowClient returns underlying GuiClient, independent instances
const f1 = root.createFront({ baseUrl: 'http://127.0.0.1:1/', autoConnect: false });
const f2 = root.createFront({ baseUrl: 'http://127.0.0.1:1/', autoConnect: false });
try {
  if ('low' in f1 || f1.low !== undefined) {
    throw new Error('front.low must not exist on Front');
  }
  const c1 = low.getLowClient(f1);
  const c2 = low.getLowClient(f2);
  if (!c1 || !c2 || typeof c1.connect !== 'function' || c1 === c2) {
    throw new Error('getLowClient did not return distinct underlying GuiClient instances');
  }
  let badLowErr = null;
  try {
    low.getLowClient({});
  } catch (err) {
    badLowErr = err;
  }
  if (!(badLowErr instanceof root.ActionError) || badLowErr.code !== 'invalid-argument' || badLowErr.outcome !== 'refused') {
    throw new Error('getLowClient({}) did not reject with invalid-argument/refused ActionError');
  }
} finally {
  f1.close();
  f2.close();
}

// 4. Root connect() and createFront() reject http/socket options before transport starts
let transportCalls = 0;
const spyHttp = async () => { transportCalls++; throw new Error('unexpected http call'); };
const spySocket = () => { transportCalls++; throw new Error('unexpected socket call'); };
for (const [label, call] of [
  ['createFront({ http })', () => root.createFront({ baseUrl: 'http://127.0.0.1:1/', autoConnect: false, http: spyHttp })],
  ['createFront({ socket })', () => root.createFront({ baseUrl: 'http://127.0.0.1:1/', autoConnect: false, socket: spySocket })],
]) {
  let caught = null;
  try { call(); } catch (err) { caught = err; }
  if (!(caught instanceof root.ActionError) || caught.outcome !== 'refused') {
    throw new Error(label + ' did not throw refused ActionError: ' + String(caught));
  }
}
for (const [label, call] of [
  ['connect({ http })', () => root.connect({ baseUrl: 'http://127.0.0.1:1/', http: spyHttp })],
  ['connect({ socket })', () => root.connect({ baseUrl: 'http://127.0.0.1:1/', socket: spySocket })],
  ['connect(url, { http })', () => root.connect('http://127.0.0.1:1/', { http: spyHttp })],
  ['connect(url, { socket })', () => root.connect('http://127.0.0.1:1/', { socket: spySocket })],
]) {
  let caught = null;
  try { await call(); } catch (err) { caught = err; }
  if (!(caught instanceof root.ActionError) || caught.outcome !== 'refused') {
    throw new Error(label + ' did not reject with refused ActionError: ' + String(caught));
  }
}
if (transportCalls !== 0) {
  throw new Error('rejected http/socket option still invoked transport: ' + transportCalls);
}

// 5. Subpath runtime exports sanity
for (const name of ['createClient', 'createFrontWithTransport', 'getLowClient', 'takeToken', 'WriteError', 'HttpError', 'parseServerUrl']) {
  if (typeof low[name] !== 'function') throw new Error('./low missing ' + name);
}
if ('UrlLike' in low) throw new Error('./low unexpectedly exports UrlLike');
for (const badUrl of [new URL('http://user:pass@127.0.0.1:8765/#token=secret-url'), { href: 'http://user:pass@127.0.0.1:8765/#token=secret-href' }]) {
  let caught = null;
  try { low.parseServerUrl(badUrl); } catch (err) { caught = err; }
  if (!(caught instanceof root.ActionError) || caught.code !== 'invalid-argument' || caught.outcome !== 'refused') {
    throw new Error('parseServerUrl did not refuse non-string input: ' + String(caught));
  }
  if (caught.message.includes('secret-url') || caught.message.includes('secret-href') || caught.message.includes('user:pass')) {
    throw new Error('parseServerUrl leaked secret in error message: ' + caught.message);
  }
}
for (const name of ['createWaveforms', 'toWaveformSegments', 'createVariableEditor', 'createMomentary', 'bindMomentary', 'caseOptionsFor', 'checkSelectionGuidance', 'buildScenarioParamRows', 'parseScenarioParamText', 'parseBusGateVariable', 'computeBusGateState', 'busGateWritesForMode', 'discoverPeerBusGates', 'discoverBusGateNetworks']) {
  if (typeof ui[name] !== 'function') throw new Error('./ui missing ' + name);
}
for (const name of ['createCanQueryController', 'createCanRowDecodeCache', 'decodeCanBatch', 'exportCan', 'matchesRawCanId', 'matchesJ1939Pgn']) {
  if (typeof can[name] !== 'function') throw new Error('./can missing ' + name);
}
for (const name of ['ProtocolError', 'readAppInfo', 'buildCanExportsPath', 'normalizeCanMonitorRegistryUri']) {
  if (typeof protocol[name] !== 'function') throw new Error('./protocol missing ' + name);
}
for (const name of ['definePanel', 'mountPanel', 'createPanelVariableHandle']) {
  if (typeof panelMod[name] !== 'function') throw new Error('./panel missing ' + name);
}
if (typeof viteMod.vehicleSilViteProxy !== 'function') throw new Error('./vite missing vehicleSilViteProxy');
const px = viteMod.vehicleSilViteProxy('ws://127.0.0.1:9000');
if (px['/ws']?.ws !== true || px['/api']?.target !== 'http://127.0.0.1:9000') throw new Error('vite proxy unexpected');

// 6. Timeline subpath works in DOM-free Node
for (const name of ['readTimeline', 'buildModel', 'modelMetadata', 'valueAt', 'decodeJ1939Id', 'filterCanFrames', 'filterEcuEvents']) {
  if (typeof tl[name] !== 'function') throw new Error('./timeline missing ' + name);
}
if (typeof tl.TIMELINE_MESSAGES !== 'object' || tl.TIMELINE_MESSAGES === null) throw new Error('./timeline missing TIMELINE_MESSAGES');
const parsed = tl.readTimeline({ vehicle_sil_timeline: 2, recorded_to_ms: 100, scenario: null, variables: [{ name: 'Body.speed', type: 'real' }], steps: [], series: [{ variable: 'Body.speed', source: 'sampled', encoding: 'changes', columns: ['at_ms', 'value'], points: [[0, 10], [100, 20]] }] });
if (!parsed.timeline) throw new Error('timeline readTimeline failed: ' + parsed.error);
const model = tl.buildModel(parsed.timeline);
const sample = tl.valueAt(model.vars[0]?.sampled, 50, model.recordedTo);
if (sample?.value !== 10) throw new Error('timeline valueAt unexpected: ' + JSON.stringify(sample));

// 7. No-arg connect() shares 1 connection per module graph while createFront() is independent
{
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const origWS = globalThis.WebSocket;
  let wsOpens = 0;
  try {
    globalThis.window = {
      location: { href: 'http://127.0.0.1:8765/', hash: '', origin: 'http://127.0.0.1:8765', protocol: 'http:', host: '127.0.0.1:8765' },
      history: { replaceState() {} },
    };
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.endsWith('/api/app')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            vehicle_sil_gui: protocol.PROTOCOL_VERSION,
            features: [protocol.SAMPLE_PROVENANCE_FEATURE],
            version: '0.13.0',
            instance: 'inst-1',
            root: '.',
            initial_file: 'simulation.yaml',
            launcher: {
              path: '/path/to/vehicle_sil_launch',
              usable: true,
              problems: [],
              version: {
                vehicle_sil_launch: 1,
                vehicle_sil: '0.13.0',
                formats: { check: 2, run: 3, events: 4, describe: 1, test: 2, timeline: 2, connections: 1, control_metrics: 1 },
                features: [],
              },
            },
            variables: { available: false, reason: 'none' },
            limits: {
              log_lines_per_source: 2000,
              check_timeout_s: 120,
              speed_min: 1e-6,
              speed_max: 1_000_000,
              speed_default: 1,
              step_ms_max: 1_000_000_000_000,
              watches: 16,
              watch_variables: 2000,
              watch_period_ms_min: 20,
              watch_period_ms_max: 60_000,
              writes_per_request: 256,
              write_at_ms_max: 1_000_000_000_000,
              write_timeout_s: 5.0,
              can: {
                max_frames: 20_000,
                max_frames_per_network: 10_000,
                max_bytes: 8 * 1024 * 1024,
                ws_batch_frames: 512,
                ws_period_ms_min: 50,
                ws_period_ms_default: 100,
                ws_period_ms_max: 5000,
              },
            },
          }),
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    };
    globalThis.WebSocket = class FakeWS {
      constructor() {
        wsOpens++;
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hello',
              vehicle_sil_gui: protocol.PROTOCOL_VERSION,
              features: [protocol.SAMPLE_PROVENANCE_FEATURE],
              version: '0.13.0',
              instance: 'inst-1',
              stream_seq: 1,
              session: null,
              allowed: {
                start: { ok: true, reason: null, message: null, caution: null },
                stop: { ok: false, reason: 'not-running', message: 'not running', caution: null },
                force: { ok: false, reason: 'not-running', message: 'not running', caution: null },
                save: { ok: true, reason: null, message: null, caution: null },
              },
              replay: null,
              runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
              timelines: [],
            }),
          });
          this.onmessage?.({ data: JSON.stringify({ type: 'synced', stream_seq: 2, run_id: null, last_seq: 0 }) });
        });
      }
      send() {}
      close() {}
    };
    const s1 = await root.connect();
    const s2 = await root.connect();
    if (s1 !== s2) throw new Error('no-arg connect() did not return the same shared Front');
    if (low.getLowClient(s1) !== low.getLowClient(s2)) throw new Error('no-arg connect() did not share one GuiClient');
    if (wsOpens !== 1) throw new Error('no-arg connect() opened ' + wsOpens + ' sockets instead of 1');
    const indep = root.createFront({ baseUrl: 'http://127.0.0.1:8765/', autoConnect: false });
    if (low.getLowClient(indep) === low.getLowClient(s1)) throw new Error('createFront() must not alias shared connect()');
    indep.close();
    s1.close();
  } finally {
    if (origWindow === undefined) delete globalThis.window; else globalThis.window = origWindow;
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWS;
  }
}

// 8. Bundle separation checks
const fs = await import('node:fs');
const dist = ${JSON.stringify(join('node_modules', ...NAME.split('/'), 'dist'))};
const tlMjs = fs.readFileSync(${JSON.stringify(join('node_modules', ...NAME.split('/'), 'timeline', 'vehicle-sil-timeline.mjs'))}, 'utf8');
if (/\\bmodule\\.exports\\b/.test(tlMjs)) throw new Error('timeline ESM bundle must not contain module.exports');
const rootJs = fs.readFileSync(dist + '/vehicle-sil-gui-client.mjs', 'utf8');
if (rootJs.includes('vsil-status')) throw new Error('root bundle contains custom elements');
const partsJs = fs.readFileSync(dist + '/vehicle-sil-gui-elements.mjs', 'utf8');
if (partsJs.includes('class ActionError')) throw new Error('elements bundle duplicates ActionError');
`;
}

/** Installs the real .tgz into an external temp directory (zero repo paths) and verifies types + runtime. */
async function checkInstalledTarball(tgzPath, tsc) {
  const checkDir = mkdtempSync(join(tmpdir(), 'vsil-pack-check-'));
  try {
    writeFileSync(
      join(checkDir, 'package.json'),
      JSON.stringify({ private: true, type: 'module' }),
    );
    runNpmSync(
      ['install', '--offline', '--no-audit', '--no-fund', '--no-package-lock', tgzPath],
      checkDir,
      'npm install packed .tgz into external temp dir',
    );
    const installedPkgDir = join(checkDir, 'node_modules', ...NAME.split('/'));
    if (!existsSync(join(installedPkgDir, 'package.json'))) {
      fail('npm install of packed .tgz did not populate node_modules/@vehicle-sil/gui-client');
    }

    verifyInstalledManifest(installedPkgDir);

    cpSync(
      join(installedPkgDir, 'dist', PANEL_DTS_FILENAME),
      join(checkDir, 'standalone-panel.d.ts'),
    );

    // 1. DOM-free strict checks (ES2023, types: [], strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes, skipLibCheck: false)
    writeFileSync(join(checkDir, 'dom-free.ts'), `export {};\n${DOM_FREE_EXAMPLE}`);
    writeFileSync(join(checkDir, 'dom-subpaths.ts'), `export {};\n${DOM_SUBPATHS_EXAMPLE}`);

    // 2. Built-in contract examples + exhaustive README examples (zero blind skips).
    const readmeInventory = collectReadmeExamples(REPOSITORY);
    const ts = fromWeb('typescript');
    verifyJsonAndFragmentBlocks(
      readmeInventory.byCategory['json-data'],
      readmeInventory.byCategory['ts-style-fragment'],
      ts,
    );

    const stagedVanilla = stageVanillaReadmeBlocks(
      readmeInventory.byCategory['vanilla-ts'],
      checkDir,
    );
    const builtIns = [
      { what: 'gui/client/pack.mjs (TIMELINE_EXAMPLE)', code: TIMELINE_EXAMPLE },
      { what: 'gui/client/pack.mjs (ELEMENTS_EXAMPLE)', code: ELEMENTS_EXAMPLE },
      { what: 'gui/client/pack.mjs (VITE_EXAMPLE)', code: VITE_EXAMPLE },
      { what: 'gui/client/pack.mjs (PANEL_EXAMPLE)', code: PANEL_EXAMPLE },
      {
        what: 'gui/client/pack.mjs (STANDALONE_PANEL_DTS_EXAMPLE)',
        code: STANDALONE_PANEL_DTS_EXAMPLE,
      },
    ];
    const exampleFileNames = [...stagedVanilla.files];
    const labelByFile = new Map([
      ['dom-free.ts', 'gui/client/pack.mjs (DOM_FREE_EXAMPLE)'],
      ['dom-subpaths.ts', 'gui/client/pack.mjs (DOM_SUBPATHS_EXAMPLE)'],
    ]);
    builtIns.forEach(({ what, code }, index) => {
      const fileName = `example-${index}.ts`;
      exampleFileNames.push(fileName);
      labelByFile.set(fileName, what);
      writeFileSync(join(checkDir, fileName), `export {};\n${code}`);
    });

    const modes = [
      ['nodenext', { module: 'nodenext', moduleResolution: 'nodenext' }],
      ['bundler', { module: 'preserve', moduleResolution: 'bundler' }],
    ];
    const tscRuns = [];
    for (const [mode, settings] of modes) {
      // Strict DOM-free check (., ./low, ./protocol)
      const domFreeCfg = join(checkDir, `tsconfig.dom-free.${mode}.json`);
      writeFileSync(
        domFreeCfg,
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            noEmit: true,
            skipLibCheck: false,
            target: 'ES2023',
            lib: ['ES2023'],
            types: [],
            ...settings,
          },
          files: ['dom-free.ts'],
        }),
      );
      tscRuns.push({ mode: `dom-free:${mode}`, config: domFreeCfg });

      // Strict DOM subpaths check (., ./ui, ./can, ./low, ./protocol)
      const domSubpathsCfg = join(checkDir, `tsconfig.dom-subpaths.${mode}.json`);
      writeFileSync(
        domSubpathsCfg,
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            noEmit: true,
            skipLibCheck: false,
            target: 'ES2023',
            lib: ['ES2023', 'DOM'],
            types: [],
            ...settings,
          },
          files: ['dom-subpaths.ts'],
        }),
      );
      tscRuns.push({ mode: `dom-subpaths:${mode}`, config: domSubpathsCfg });

      // Full built-in examples + all vanilla-ts README blocks check
      const examplesCfg = join(checkDir, `tsconfig.examples.${mode}.json`);
      writeFileSync(
        examplesCfg,
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            target: 'ES2023',
            lib: ['ES2023', 'DOM'],
            types: [],
            ...settings,
          },
          files: exampleFileNames,
        }),
      );
      tscRuns.push({ mode: `examples:${mode}`, config: examplesCfg });
    }

    const tTsc = performance.now();
    const results = await Promise.allSettled(
      tscRuns.map(({ config }) => nodeAsync(tsc, ['-p', config], checkDir)),
    );
    const failures = [];
    for (let i = 0; i < results.length; i++) {
      const res = results[i];
      if (res.status === 'rejected') {
        const { mode, config } = tscRuns[i];
        const raw = res.reason instanceof Error ? res.reason.message : String(res.reason);
        const withReadmeLines = attributeDiagnostics(raw, stagedVanilla.fileMap);
        const attributed = withReadmeLines.replace(
          /\b(example-\d+\.ts|dom-free\.ts|dom-subpaths\.ts)\b/g,
          (m) => {
            const label = labelByFile.get(m);
            return label ? `${m} [${label}]` : m;
          },
        );
        failures.push(`${mode} (${relative(REPOSITORY, tsc)} -p ${config}):\n${attributed}`);
      }
    }
    if (failures.length > 0) {
      fail(failures.join('\n\n'));
    }

    // Verify zero-build JS README blocks, HTML custom-element README blocks, and negative v0.12.0 migration blocks.
    const runNode = (script, args, cwd) => node(script, args, cwd);
    verifyZeroBuildJsBlocks(readmeInventory.byCategory['zero-build-js'], {
      installedPkgDir,
      checkDir,
      tsc,
      runNode,
    });
    verifyHtmlElementBlocks(readmeInventory.byCategory['html-elements'], {
      installedPkgDir,
      checkDir,
      tsc,
      runNode,
    });
    verifyNegativeMigrationBlocks(readmeInventory.byCategory['negative-migration'], {
      installedPkgDir,
      checkDir,
      tsc,
      runNode,
    });

    // Verify published tsconfig.json snippet in distributed panel.d.ts against a realistic tools/current/client/ layout
    // and examples/ecu_main/panels/rpm-bar.js via `tsc --noEmit --checkJs`.
    const panelDtsText = readFileSync(join(installedPkgDir, 'dist', PANEL_DTS_FILENAME), 'utf8');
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
    cpSync(
      join(installedPkgDir, 'dist', PANEL_DTS_FILENAME),
      join(consumerClientDir, PANEL_DTS_FILENAME),
    );
    for (const entryFile of BROWSER_ENTRY_FILES) {
      cpSync(join(installedPkgDir, 'dist', entryFile), join(consumerClientDir, entryFile));
    }
    if (existsSync(join(installedPkgDir, 'dist', 'chunks'))) {
      cpSync(join(installedPkgDir, 'dist', 'chunks'), join(consumerClientDir, 'chunks'), {
        recursive: true,
      });
    }
    cpSync(
      join(installedPkgDir, 'dist', ELEMENTS_CSS_FILENAME),
      join(consumerClientDir, ELEMENTS_CSS_FILENAME),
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
        `import { definePanel } from '/vsil/vehicle-sil-gui-panel.mjs';\n` +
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
    for (const order of ['root-first', 'low-first']) {
      try {
        execFileSync(process.execPath, ['--input-type=module', '-e', buildRuntimeProbe(order)], {
          cwd: checkDir,
          stdio: 'pipe',
        });
      } catch (error) {
        fail(`importing ${NAME} with Node (${order}): ${String(error.stderr ?? error).trim()}`);
      }
    }
    const probeMs = performance.now() - tProbe;
    return { tscMs, probeMs, readmeSummary: summarizeInventory(readmeInventory) };
  } finally {
    rmSync(checkDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = options(process.argv.slice(2));
  const version = args.version ?? serverVersion();
  mkdirSync(args.out, { recursive: true });
  const packageDir = mkdtempSync(join(tmpdir(), 'vsil-pack-stage-'));
  let createdTgz = null;
  let succeeded = false;

  try {
    const tBuild = performance.now();
    const built = await buildClient({
      outDir: join(packageDir, 'dist'),
      includeVite: true,
      emitManifest: false,
    });
    writeFileSync(join(packageDir, 'dist', 'empty.mjs'), EMPTY_MODULE);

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
        '.': {
          types: './types/index.d.ts',
          default: './dist/vehicle-sil-gui-client.mjs',
        },
        './ui': {
          types: './types/ui.d.ts',
          default: './dist/vehicle-sil-gui-ui.mjs',
        },
        './can': {
          types: './types/can-public.d.ts',
          default: './dist/vehicle-sil-gui-can.mjs',
        },
        './low': {
          types: './types/low.d.ts',
          default: './dist/vehicle-sil-gui-low.mjs',
        },
        './protocol': {
          types: './types/protocol-public.d.ts',
          default: './dist/vehicle-sil-gui-protocol.mjs',
        },
        './elements': {
          types: './types/elements/index.d.ts',
          default: './dist/vehicle-sil-gui-elements.mjs',
        },
        './elements.css': {
          types: './types/elements-css.d.ts',
          style: './dist/vehicle-sil-elements.css',
          default: './dist/vehicle-sil-elements.css',
        },
        './panel': {
          types: './types/panel.d.ts',
          default: './dist/vehicle-sil-gui-panel.mjs',
        },
        './timeline': {
          types: './timeline/vehicle-sil-timeline.d.ts',
          default: './timeline/vehicle-sil-timeline.mjs',
        },
        './vite': {
          types: './types/vite.d.ts',
          default: './dist/vite.mjs',
        },
        './react': {
          types: './types/frameworks/react.d.ts',
          default: './dist/empty.mjs',
        },
        './vue': {
          types: './types/frameworks/vue.d.ts',
          default: './dist/empty.mjs',
        },
        './svelte': {
          types: './types/frameworks/svelte.d.ts',
          default: './dist/empty.mjs',
        },
      },
      types: './types/index.d.ts',
      // Importing the timeline or the parts defines elements: a bundler must keep that import.
      sideEffects: [
        './dist/vehicle-sil-gui-elements.mjs',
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

    const tPack = performance.now();
    const packOutput = runNpmSync(
      ['pack', '--json', '--pack-destination', args.out],
      packageDir,
      'npm pack',
    );
    const packed = JSON.parse(packOutput)[0];
    const tgz = join(args.out, packed.filename);
    createdTgz = tgz;

    const files = packed.files.map((f) => f.path);
    const requiredFiles = [
      'package.json',
      'README.md',
      'README.ja.md',
      'LICENSE',
      ...ALL_ENTRY_FILES.map((name) => `dist/${name}`),
      ...built.chunks.map((rel) => `dist/${rel}`),
      `dist/${ELEMENTS_CSS_FILENAME}`,
      `dist/${PANEL_DTS_FILENAME}`,
      'dist/empty.mjs',
      'types/index.d.ts',
      'types/ui.d.ts',
      'types/can-public.d.ts',
      'types/low.d.ts',
      'types/protocol-public.d.ts',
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
    ];
    for (const needed of requiredFiles) {
      if (!files.includes(needed)) fail(`the package has no ${needed}`);
    }
    for (const forbidden of [
      `dist/${MANIFEST_FILENAME}`,
      'dist/index.js',
      'dist/elements.js',
      'types/internal.d.ts',
    ]) {
      if (files.includes(forbidden)) fail(`the package must not include ${forbidden}`);
    }
    if (files.some((f) => f.startsWith('types/testing/'))) {
      fail('the package must not include types/testing/*');
    }
    const packMs = performance.now() - tPack;

    // Install and verify the exact .tgz we just built in an external temporary directory.
    const { tscMs, probeMs, readmeSummary } = await checkInstalledTarball(tgz, tsc);
    succeeded = true;

    console.log(
      `pack-client: ${relative(process.cwd(), tgz)} (${NAME} ${version}, ${files.length} files, ${built.chunks.length} chunks; ` +
        `external .tgz Node + DOM-free/DOM nodenext/bundler + ${readmeSummary}; build ${fmtSec(buildMs)}, pack ${fmtSec(packMs)}, tsc ${fmtSec(tscMs)}, probe ${fmtSec(probeMs)})`,
    );
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
    if (!succeeded && createdTgz) {
      rmSync(createdTgz, { force: true });
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(`pack-client: FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
