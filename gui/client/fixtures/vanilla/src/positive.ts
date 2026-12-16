import {
  MAX_CAN_CODEC_DECODE_BATCH_ITEMS,
  busGateWritesForMode,
  caseOptionsFor,
  computeBusGateState,
  connect,
  createFront,
  createVariableEditor,
  createWaveforms,
  parseBusGateVariable,
  parseServerUrl,
  until,
} from '@vehicle-sil/gui-client';
import type {
  BusGateState,
  CanCodecDecodeBatchResponse,
  CanWindowResult,
  CaseOption,
  DashboardPanelProps,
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
import '@vehicle-sil/gui-client/elements';
import { pageIntent, setUiText } from '@vehicle-sil/gui-client/elements';
import type {
  VsilBusGatesElement,
  VsilCaseSelectElement,
  VsilElementContracts,
  VsilMomentaryElement,
  VsilNumberElement,
  VsilRunControlsElement,
  VsilScenarioSelectElement,
  VsilSelectElement,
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
import { vehicleSilViteProxy } from '@vehicle-sil/gui-client/vite';

export async function checkVanillaSdk(url: string): Promise<void> {
  const parsed = parseServerUrl(url);
  const baseUrl: string = parsed.baseUrl;
  const token: string | null = parsed.token;
  const front: Front = await connect(url, { waitForSync: true });
  const browserFront: Front = createFront();
  const partialFront: Front = createFront({ watchPeriodMs: 50 });
  const synced: FrontStatus = await front.synced({ timeoutMs: 5000 });
  const activeRunId: string | null = synced.run_id;
  const gateWrites = busGateWritesForMode('CAN1', 'rx-cut');
  const batchWrites: FlatVariableWrites = {
    ...Object.fromEntries(Object.entries(gateWrites).map(([k, v]) => [`Engine.${k}`, v])),
    'Engine.e.throttle': 25,
  };
  const queuedBatch: FrontQueuedOperation = await front.enqueueVariables(batchWrites);
  await front.writeVariables(batchWrites);
  const decodedBatch: CanCodecDecodeBatchResponse = await front.decodeCanBatch({ items: [] });
  const writeStatus: WriteStatus = front.variable('Engine.e.throttle').get().write_status;
  const queuedValue = writeStatus.kind === 'queued' ? writeStatus.value : null;
  void [
    browserFront,
    partialFront,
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
    { file: 'bench.yaml', parameters: { 'Engine.e.gain': 1 } },
  );
  const ensuredRun: RunHandle = await front.run.ensurePaused({}, { file: 'bench.yaml' });
  const currentRun: RunHandle | null = front.run.current();
  const attachedRun: RunHandle = front.run.attach(runHandle.target);
  const dottedRef: VariableRef = { peer: 'Engine.ecu', name: 'speed' };
  const snapRes: ReadSnapshotResult<{ rpm: string; dotted: VariableRef }> =
    await ensuredRun.readSnapshot({ rpm: 'Engine.e.speed', dotted: dottedRef });
  const snapReading: SnapshotReading = snapRes.readings.rpm;
  const stepOpts: StepAndReadOptions = {
    writes: { 'Engine.e.throttle': 25 },
    stepMs: 10,
    read: { rpm: 'Engine.e.speed', dotted: dottedRef },
  };
  const stepRes: StepAndReadResult = await ensuredRun.stepAndRead(stepOpts);
  const stepWin: StepWindow = stepRes.time;
  const canFrames: CanWindowResult<'frames'> = await ensuredRun.queryCanWindow(stepWin, {
    network: 'CAN1',
    canId: 0x123,
  });
  const canJ1939: CanWindowResult<'j1939'> = await ensuredRun.queryCanWindow(stepWin, {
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
    ensuredRun,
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
  pageIntent.reset({ scenario: 'scenarios/a.yaml' });
  pageIntent.reset();

  const status = document.createElement('vsil-status');
  status.client = front;

  const run: VsilRunControlsElement = document.createElement('vsil-run-controls');
  run.client = front;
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
  time.client = front;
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

  const slider: VsilSliderElement = document.createElement('vsil-slider');
  slider.client = front;
  slider.variable = 'Engine.e.throttle';
  slider.periodMs = 20;
  slider.step = 5;
  slider.min = 0;
  slider.max = 100;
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
      void code;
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
  select.client = front;
  select.file = 'bench.yaml';
  const variantSelect: VsilVariantSelectElement = document.createElement('vsil-variant-select');
  variantSelect.client = front;
  variantSelect.file = 'bench.yaml';
  const caseSelect: VsilCaseSelectElement = document.createElement('vsil-case-select');
  caseSelect.client = front;
  caseSelect.file = 'bench.yaml';
  const result = document.createElement('vsil-scenario-result');
  result.client = front;
  const tlWrap = document.createElement('vsil-timeline');
  tlWrap.client = front;
  const conn = document.createElement('vsil-connect');
  conn.client = front;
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
    'vsil-bus-gates',
    'vsil-case-select',
    'vsil-momentary',
    'vsil-number',
    'vsil-select',
    'vsil-switch',
    'vsil-variant-select',
  ];
  const _tlTag: keyof VehicleSilTimelineContract = 'vehicle-sil-timeline';
  void [
    _tags,
    _tlTag,
    status,
    run,
    time,
    val,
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
