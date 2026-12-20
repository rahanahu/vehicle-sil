import { connect, createFront, until } from '@vehicle-sil/gui-client';
import type {
  CanWindowResult,
  DashboardResponse,
  Front,
  FrontQueuedOperation,
  FrontResult,
  FrontStatus,
  FlatVariableWrites,
  ReadSnapshotResult,
  RunHandle,
  SnapshotReading,
  StepAndReadOptions,
  StepAndReadResult,
  StepWindow,
  VariableInfo,
  VariableRef,
  WriteStatus,
} from '@vehicle-sil/gui-client';
import {
  busGateWritesForMode,
  caseOptionsFor,
  computeBusGateState,
  createVariableEditor,
  createWaveforms,
  parseBusGateVariable,
} from '@vehicle-sil/gui-client/ui';
import type { BusGateState, CaseOption } from '@vehicle-sil/gui-client/ui';
import { MAX_CAN_CODEC_DECODE_BATCH_ITEMS, decodeCanBatch } from '@vehicle-sil/gui-client/can';
import type { CanCodecDecodeBatchResponse } from '@vehicle-sil/gui-client/can';
import { parseServerUrl } from '@vehicle-sil/gui-client/low';
import '@vehicle-sil/gui-client/elements';
import { setUiText } from '@vehicle-sil/gui-client/elements';
import type {
  SliderCommitMode,
  VsilBusGatesElement,
  VsilCaseSelectElement,
  VsilConfigSelectElement,
  VsilElementContracts,
  VsilMeterElement,
  VsilMomentaryElement,
  VsilNumberElement,
  VsilRunControlsElement,
  VsilScenarioSelectElement,
  VsilSelectElement,
  VsilSessionElement,
  VsilSliderElement,
  VsilSwitchElement,
  VsilTimeControlsElement,
  VsilValueElement,
  VsilVariantSelectElement,
  VsilWriteElement,
  WriteOutcome,
  WriteQueuedInfo,
} from '@vehicle-sil/gui-client/elements';
import { buildModel, readTimeline, valueAt } from '@vehicle-sil/gui-client/timeline';
import type {
  TimelineDocument,
  TimelineModel,
  VehicleSilTimelineContract,
  VehicleSilTimelineElement,
} from '@vehicle-sil/gui-client/timeline';
import { definePanel, mountPanel } from '@vehicle-sil/gui-client/panel';
import type { DashboardPanelProps } from '@vehicle-sil/gui-client/panel';
import { vehicleSilViteProxy } from '@vehicle-sil/gui-client/vite';

export async function checkVanillaSdk(url: string): Promise<void> {
  const parsed = parseServerUrl(url);
  const baseUrl: string = parsed.baseUrl;
  const token: string | null = parsed.token;
  const front: Front = await connect(url, { waitForSync: true });
  const browserFront: Front = createFront();
  const partialFront: Front = createFront({ watchPeriodMs: 50 });
  class ServerConfig {
    baseUrl = url;
    autoConnect = false;
  }
  const classFront: Front = createFront(new ServerConfig());
  const synced: FrontStatus = await front.synced({ timeoutMs: 5000 });
  const activeRunId: string | null = synced.run_id;
  const gateWrites = busGateWritesForMode('CAN1', 'rx-cut');
  const batchWrites: FlatVariableWrites = {
    ...Object.fromEntries(Object.entries(gateWrites).map(([k, v]) => [`Engine.${k}`, v])),
    'Engine.e.throttle': 25,
  };
  const queuedBatch: FrontQueuedOperation = await front.enqueueVariables(batchWrites);
  await front.writeVariables(batchWrites);
  const decodedBatch: CanCodecDecodeBatchResponse = await decodeCanBatch(front, { items: [] });
  const writeStatus: WriteStatus = front.variable('Engine.e.throttle').get().write_status;
  const queuedValue = writeStatus.kind === 'queued' ? writeStatus.value : null;
  void [
    browserFront,
    partialFront,
    classFront,
    activeRunId,
    queuedBatch,
    decodedBatch,
    queuedValue,
    MAX_CAN_CODEC_DECODE_BATCH_ITEMS,
  ];
  const tlDoc: unknown = await front.timeline();
  const dash: DashboardResponse = await front.dashboard({ file: 'bench.yaml' });
  const runHandle: RunHandle = await front.run.start(
    { start_paused: true },
    { file: 'bench.yaml', parameters: { 'Engine.e.gain': 1 }, waitUntil: 'ready' },
  );
  const currentRun: RunHandle | null = front.run.current();
  const attachedRun: RunHandle = front.run.attach(runHandle.target);
  const dottedRef: VariableRef = { peer: 'Engine.ecu', name: 'speed' };
  const snapRes: ReadSnapshotResult<{ rpm: string; dotted: VariableRef }> =
    await runHandle.readSnapshot({ rpm: 'Engine.e.speed', dotted: dottedRef });
  const snapReading: SnapshotReading = snapRes.readings.rpm;
  const stepOpts: StepAndReadOptions = {
    writes: { 'Engine.e.throttle': 25 },
    stepMs: 10,
    read: { rpm: 'Engine.e.speed', dotted: dottedRef },
  };
  const stepRes: StepAndReadResult = await runHandle.stepAndRead(stepOpts);
  const stepWin: StepWindow = stepRes.time;
  const canFrames: CanWindowResult<'frames'> = await runHandle.queryCanWindow(stepWin, {
    network: 'CAN1',
    canId: 0x123,
  });
  const canJ1939: CanWindowResult<'j1939'> = await runHandle.queryCanWindow(stepWin, {
    mode: 'j1939',
    network: 'CAN1',
    pgn: 0xff10,
  });
  void [snapReading, canFrames, canJ1939];
  const tlUrl: string | null = front.timeline_url.get();
  const ready: FrontStatus = await runHandle.ready();
  const done: FrontResult = await runHandle.done();
  await runHandle.stop();
  await front.run.forceStop({ target: runHandle.target });
  const waited = await until(front.status, (s) => s.run === 'running', {
    failIf: (s) => (s.run === 'crashed' ? 'crashed' : false),
  });
  const variable = front.variable('Engine.e.throttle');
  const info: VariableInfo | null = variable.get().info;
  const waveforms = createWaveforms(front);
  waveforms.setSignals(['Engine.e.throttle', { peer: 'Engine', name: 'e.speed' }]);
  const editor = createVariableEditor(front, 'Engine.e.throttle', { periodMs: 20, visible: true });
  const checked = await front.check({ scenario: 'scenarios/a.yaml' });
  const cases: CaseOption[] = caseOptionsFor(checked.scenario, checked.variant);
  const panelProps: DashboardPanelProps<{ title?: string }> = {
    front,
    options: { title: 'Panel' },
    variables: [{ peer: 'Engine', name: 'e.throttle' }],
  };
  void [
    baseUrl,
    token,
    synced,
    tlDoc,
    dash,
    ready,
    done,
    runHandle,
    currentRun,
    attachedRun,
    tlUrl,
    waited,
    info,
    waveforms,
    editor,
    cases,
    panelProps,
  ];
}

export function checkVanilla(front: Front): void {
  const session: VsilSessionElement = document.createElement('vsil-session');
  session.client = front;
  session.draft.update({ scenario: 'scenarios/a.yaml' });
  session.draft.reset();
  session.url = 'http://127.0.0.1:8080/';
  session.token = 'tok';
  session.watchPeriodMs = 50;
  session.addEventListener('vsil-status', (e) => {
    const link: FrontStatus['link'] = e.detail.link;
    void link;
  });
  const sessionFront: Front | null = session.front;
  void sessionFront;

  const configSelect: VsilConfigSelectElement = document.createElement('vsil-config-select');
  session.append(configSelect);
  configSelect.value = 'simulation.yaml';
  configSelect.addEventListener('vsil-config-change', (e) => {
    const file: string | null = e.detail.file;
    void file;
  });

  const status = document.createElement('vsil-status');
  status.client = front;

  const run: VsilRunControlsElement = document.createElement('vsil-run-controls');
  session.append(run);
  run.intent = { speed: 'max' };
  run.startPaused = true;
  run.recordCan = true;
  run.recordEvents = false;
  run.labelStart = 'Run';
  run.labelStop = 'Stop';
  run.labelForceStop = 'Kill';
  run.file = 'bench.yaml';
  setUiText({ start: 'Run' });
  setUiText(null);
  void [vehicleSilViteProxy(), definePanel, mountPanel];

  const time: VsilTimeControlsElement = document.createElement('vsil-time-controls');
  session.append(time);
  time.speeds = '0.5 1 max';
  time.stepMs = 25;
  time.stepMs = '50';
  time.labelPause = 'P';
  time.labelResume = 'R';
  time.labelStep = 'S';
  time.labelRunUntil = 'U';

  const val: VsilValueElement = document.createElement('vsil-value');
  val.client = front;
  val.variable = 'Dash.d.speed';
  val.periodMs = 20;
  val.on = 'ON';
  val.off = 'off';
  val.noUnit = true;

  const meter: VsilMeterElement = document.createElement('vsil-meter');
  meter.client = front;
  meter.variable = 'Dash.d.speed';
  meter.periodMs = 20;
  meter.min = 0;
  meter.max = 4000;
  meter.low = 500;
  meter.high = 3500;
  meter.optimum = 2000;
  meter.noUnit = false;
  meter.quiet = 'stale-peer';

  const slider: VsilSliderElement = document.createElement('vsil-slider');
  slider.client = front;
  slider.variable = 'Engine.e.throttle';
  slider.periodMs = 20;
  slider.step = 5;
  slider.min = 0;
  slider.max = 100;
  const mode: SliderCommitMode = 'input';
  slider.commitOn = mode;
  slider.commitOn = 'change';
  slider.addEventListener('vsil-write-queued', (e) => {
    const info: WriteQueuedInfo = e.detail;
    const seq: number = info.seq;
    void seq;
  });
  slider.addEventListener('vsil-write-result', (e) => {
    const outcome: WriteOutcome = e.detail;
    if (outcome.ok) {
      const at: number | null = outcome.applied_at_ms;
      void at;
    } else {
      const code: string = outcome.error.code;
      const phase: 'not-applied' | 'unknown' = outcome.phase;
      void [code, phase];
    }
  });

  const num: VsilNumberElement = document.createElement('vsil-number');
  num.client = front;
  num.variable = 'Engine.e.rpm';
  num.periodMs = 20;
  num.step = 50;
  num.min = 0;
  num.max = 8000;
  num.label = 'Apply';
  num.addEventListener('vsil-write-queued', (e) => {
    const seq: number = e.detail.seq;
    void seq;
  });
  num.addEventListener('vsil-write-result', (e) => {
    if (e.detail.ok) {
      const at: number | null = e.detail.applied_at_ms;
      void at;
    } else {
      const code: string = e.detail.error.code;
      void code;
    }
  });

  const enumSelect: VsilSelectElement = document.createElement('vsil-select');
  enumSelect.client = front;
  enumSelect.variable = 'Engine.e.mode';
  enumSelect.periodMs = 50;
  enumSelect.addEventListener('vsil-write-queued', (e) => {
    const seq: number = e.detail.seq;
    void seq;
  });
  enumSelect.addEventListener('vsil-write-result', (e) => {
    if (e.detail.ok) {
      const late: boolean = e.detail.late;
      void late;
    } else {
      const code: string = e.detail.error.code;
      void code;
    }
  });

  const sw: VsilSwitchElement = document.createElement('vsil-switch');
  sw.client = front;
  sw.variable = 'Engine.e.enabled';
  sw.periodMs = 20;
  sw.on = 'ON';
  sw.off = 'OFF';
  sw.quiet = 'read-only';
  const mom: VsilMomentaryElement = document.createElement('vsil-momentary');
  mom.client = front;
  mom.variable = 'Engine.e.horn';
  mom.on = 1;
  mom.off = 0;
  mom.allowWhilePaused = true;
  mom.label = 'Horn';
  mom.quiet = 'paused';
  sw.addEventListener('vsil-write-queued', (e) => {
    const seq: number = e.detail.seq;
    void seq;
  });
  sw.addEventListener('vsil-write-result', (e) => {
    if (e.detail.ok) {
      const at: number | null = e.detail.applied_at_ms;
      void at;
    } else {
      const code: string = e.detail.error.code;
      void code;
    }
  });

  const write: VsilWriteElement = document.createElement('vsil-write');
  write.client = front;
  write.variable = 'Engine.e.flag';
  write.periodMs = 50;
  write.value = false;
  write.value = 0;
  write.value = 'eco';
  write.value = null;
  write.label = 'Cut';
  write.quiet = 'already';
  write.addEventListener('vsil-write-queued', (e) => {
    const runId: string = e.detail.run_id;
    void runId;
  });
  write.addEventListener('vsil-write-result', (e) => {
    if (e.detail.ok) {
      const late: boolean = e.detail.late;
      void late;
    } else {
      const outcome: 'refused' | 'unknown' = e.detail.error.outcome;
      void outcome;
    }
  });

  const select: VsilScenarioSelectElement = document.createElement('vsil-scenario-select');
  session.append(select);
  select.file = 'bench.yaml';
  const variantSelect: VsilVariantSelectElement = document.createElement('vsil-variant-select');
  session.append(variantSelect);
  variantSelect.file = 'bench.yaml';
  const caseSelect: VsilCaseSelectElement = document.createElement('vsil-case-select');
  session.append(caseSelect);
  caseSelect.file = 'bench.yaml';
  const result = document.createElement('vsil-scenario-result');
  result.client = front;
  const tlWrap = document.createElement('vsil-timeline');
  tlWrap.client = front;
  const conn = document.createElement('vsil-connect');
  session.append(conn);
  conn.network = 'CAN1';
  conn.file = 'bench.yaml';
  const outside = document.createElement('vsil-outside');
  outside.client = front;
  const busGates: VsilBusGatesElement = document.createElement('vsil-bus-gates');
  busGates.client = front;
  busGates.peer = 'Engine';
  busGates.network = 'CAN1';
  busGates.periodMs = 50;
  busGates.addEventListener('vsil-write-queued', (e) => {
    const seq: number = e.detail.seq;
    void seq;
  });
  busGates.addEventListener('vsil-write-result', (e) => {
    if (e.detail.ok) {
      const at: number | null = e.detail.applied_at_ms;
      void at;
    } else {
      const code: string = e.detail.error.code;
      void code;
    }
  });
  const parsedBus = parseBusGateVariable('ecu.bus.CAN.1.rx');
  const busState: BusGateState = computeBusGateState(true, true, true, false);
  const busBatch: Record<string, boolean> = busGateWritesForMode('CAN.1', 'rx-cut');

  const doc: TimelineDocument = {
    vehicle_sil_timeline: 2,
    recorded_to_ms: 100,
    scenario: null,
    variables: [],
    steps: [],
    series: [],
  };
  const read = readTimeline(doc);
  if (read.timeline) {
    const model: TimelineModel = buildModel(read.timeline);
    const sample = valueAt(model.vars[0]?.sampled, 50, model.recordedTo);
    void sample;
  }

  const timeline: VehicleSilTimelineElement = document.createElement('vehicle-sil-timeline');
  timeline.compact = true;
  timeline.lang = 'ja';
  timeline.variables = ['Body.*'];
  timeline.theme = 'dark';
  timeline.data = doc;
  timeline.addEventListener('load', (e) => {
    const s: string = e.detail.status;
    void s;
  });
  timeline.addEventListener('error', (e) => {
    const msg: string = e.detail.message;
    void msg;
  });
  timeline.addEventListener('cursorchange', (e) => {
    const c: number | null = e.detail.cursor;
    void c;
  });

  const _tags: (keyof VsilElementContracts)[] = [
    'vsil-session',
    'vsil-config-select',
    'vsil-status',
    'vsil-run-controls',
    'vsil-time-controls',
    'vsil-value',
    'vsil-meter',
    'vsil-slider',
    'vsil-number',
    'vsil-select',
    'vsil-switch',
    'vsil-momentary',
    'vsil-write',
    'vsil-scenario-select',
    'vsil-variant-select',
    'vsil-case-select',
    'vsil-scenario-result',
    'vsil-timeline',
    'vsil-connect',
    'vsil-outside',
    'vsil-bus-gates',
  ];
  const _tlTag: keyof VehicleSilTimelineContract = 'vehicle-sil-timeline';
  void [
    _tags,
    _tlTag,
    session,
    configSelect,
    status,
    run,
    time,
    val,
    meter,
    slider,
    num,
    enumSelect,
    sw,
    mom,
    write,
    select,
    variantSelect,
    caseSelect,
    result,
    tlWrap,
    conn,
    outside,
    busGates,
    parsedBus,
    busState,
    busBatch,
  ];
}
