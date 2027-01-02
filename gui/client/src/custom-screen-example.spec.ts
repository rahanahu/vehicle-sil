import { createLazyCanFrame, CAN_FLAG_EXTENDED } from './can';
import { ActionError, watch } from './index';
import type { CanFrame, Reason, VariableView } from './index';
import {
  bindActionButton,
  bindMomentary,
  bindNumberInput,
  createMomentary,
  createWaveforms,
  toWaveformSegments,
} from './ui';
import {
  alreadyRunning,
  commandEvent,
  defaultRuntime,
  helloMsg,
  launcherAllowed,
  ok,
  pausedState,
  refusal,
  serverAllowed,
  stateEvent,
  summary,
  useFrontHarness,
  type Rig,
} from './testing/front-harness';
import {
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVariablesSummary,
} from './testing/variables-harness';
import { loadCustomScreenModule, type CustomScreenModule } from './testing/custom-screen-loader';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { connectWithTransport } from './front';

// Minimal fake DOM matching what examples/gui_custom/screen.js and public /ui binders touch in Node tests.
type Listener = (event: Record<string, unknown>) => void;
interface ListenerEntry {
  readonly fn: Listener;
  readonly capture: boolean;
}

function addEntry(map: Map<string, Set<ListenerEntry>>, type: string, fn: Listener, opt: unknown) {
  const capture = typeof opt === 'boolean' ? opt : Boolean((opt as { capture?: boolean })?.capture);
  let set = map.get(type);
  if (!set) {
    set = new Set();
    map.set(type, set);
  }
  for (const entry of set) {
    if (entry.fn === fn && entry.capture === capture) return;
  }
  set.add({ fn, capture });
}

function removeEntry(
  map: Map<string, Set<ListenerEntry>>,
  type: string,
  fn: Listener,
  opt: unknown,
) {
  const capture = typeof opt === 'boolean' ? opt : Boolean((opt as { capture?: boolean })?.capture);
  const set = map.get(type);
  if (!set) return;
  for (const entry of set) {
    if (entry.fn === fn && entry.capture === capture) {
      set.delete(entry);
      return;
    }
  }
}

function invokeEntries(
  map: Map<string, Set<ListenerEntry>>,
  type: string,
  capture: boolean,
  payload: Record<string, unknown>,
) {
  for (const entry of [...(map.get(type) ?? [])]) {
    if (entry.capture === capture) entry.fn(payload);
  }
}

class FakeElement {
  id: string;
  tagName: string;
  type = '';
  form: FakeElement | null = null;
  textContent = '';
  disabled = false;
  value = '';
  min = '0';
  max = '100';
  step = '1';
  width = 600;
  height = 140;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  dataset: Record<string, string> = {};
  readonly classList = {
    classes: new Set<string>(),
    add: (c: string) => this.classList.classes.add(c),
    remove: (c: string) => this.classList.classes.delete(c),
    toggle: (c: string, force?: boolean) => {
      if (force === undefined) {
        if (this.classList.classes.has(c)) this.classList.classes.delete(c);
        else this.classList.classes.add(c);
      } else if (force) {
        this.classList.classes.add(c);
      } else {
        this.classList.classes.delete(c);
      }
    },
  };
  readonly attrs = new Map<string, string>();
  readonly listenerEntries = new Map<string, Set<ListenerEntry>>();
  readonly drawnRects: [number, number, number, number][] = [];
  readonly drawnPolylines: [number, number][][] = [];
  ownerDocument: FakeDocument;

  constructor(id: string, tagName: string, doc: FakeDocument) {
    this.id = id;
    this.tagName = tagName;
    this.ownerDocument = doc;
  }

  get valueAsNumber(): number {
    return Number(this.value);
  }

  getRootNode(): FakeDocument {
    return this.ownerDocument;
  }

  listenerCount(type: string): number {
    return this.listenerEntries.get(type)?.size ?? 0;
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  addEventListener(type: string, fn: Listener, options?: unknown): void {
    addEntry(this.listenerEntries, type, fn, options);
  }

  removeEventListener(type: string, fn: Listener, options?: unknown): void {
    removeEntry(this.listenerEntries, type, fn, options);
  }

  requestSubmit(submitter?: FakeElement): void {
    this.dispatch('submit', { submitter: submitter ?? null });
  }

  dispatch(type: string, event: Record<string, unknown> = {}): { defaultPrevented: boolean } {
    let defaultPrevented = false;
    const payload: Record<string, unknown> = {
      type,
      target: this,
      currentTarget: this,
      detail: 1,
      button: 0,
      buttons: 1,
      pointerId: 1,
      repeat: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isTrusted: false,
      isComposing: false,
      relatedTarget: null,
      composedPath: () => [this, this.ownerDocument],
      preventDefault: () => {
        defaultPrevented = true;
      },
      ...event,
    };

    if (type === 'focus') {
      this.ownerDocument.activeElement = this;
    } else if (type === 'blur' && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = (payload['relatedTarget'] as FakeElement | null) ?? null;
    }

    if (type === 'keydown' || type === 'keyup' || type === 'pointercancel') {
      invokeEntries(this.ownerDocument.windowListeners, type, true, payload);
    }
    if (type === 'pointerdown' || type === 'mousedown') {
      invokeEntries(this.ownerDocument.captureListeners, type, true, payload);
    }
    invokeEntries(this.listenerEntries, type, true, payload);
    invokeEntries(this.listenerEntries, type, false, payload);
    return { defaultPrevented };
  }

  getContext(): {
    clearRect: () => void;
    fillStyle: string;
    strokeStyle: string;
    lineWidth: number;
    fillRect: (...a: number[]) => void;
    beginPath: () => void;
    moveTo: (x: number, y: number) => void;
    lineTo: (x: number, y: number) => void;
    stroke: () => void;
  } {
    let currentPath: [number, number][] = [];
    return {
      clearRect: () => {
        this.drawnRects.length = 0;
        this.drawnPolylines.length = 0;
        currentPath = [];
      },
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      fillRect: (x: number, y: number, w: number, h: number) => {
        this.drawnRects.push([x, y, w, h]);
      },
      beginPath: () => {
        currentPath = [];
      },
      moveTo: (x: number, y: number) => {
        currentPath = [[x, y]];
      },
      lineTo: (x: number, y: number) => {
        currentPath.push([x, y]);
      },
      stroke: () => {
        if (currentPath.length >= 2) this.drawnPolylines.push([...currentPath]);
        currentPath = [];
      },
    };
  }
}

class FakeDocument {
  readonly elements = new Map<string, FakeElement>();
  readonly visibilityState = 'visible';
  readonly captureListeners = new Map<string, Set<ListenerEntry>>();
  readonly windowListeners = new Map<string, Set<ListenerEntry>>();
  activeElement: FakeElement | null = null;
  readonly defaultView = {
    addEventListener: (type: string, fn: Listener, options?: unknown) => {
      addEntry(this.windowListeners, type, fn, options);
    },
    removeEventListener: (type: string, fn: Listener, options?: unknown) => {
      removeEntry(this.windowListeners, type, fn, options);
    },
    dispatch: (type: string, event: Record<string, unknown> = {}) => {
      const target = (event['target'] as FakeElement | undefined) ?? null;
      const payload: Record<string, unknown> = {
        type,
        repeat: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        isTrusted: false,
        composedPath: () => (target ? [target, this] : [this]),
        preventDefault: () => undefined,
        ...event,
      };
      invokeEntries(this.windowListeners, type, true, payload);
      invokeEntries(this.windowListeners, type, false, payload);
    },
  };

  constructor() {
    const ids: [string, string][] = [
      ['link-state', 'STRONG'],
      ['run-state', 'STRONG'],
      ['sim-clock', 'STRONG'],
      ['action-message', 'P'],
      ['btn-start', 'BUTTON'],
      ['btn-start-paused', 'BUTTON'],
      ['btn-pause', 'BUTTON'],
      ['btn-step-10', 'BUTTON'],
      ['btn-step-100', 'BUTTON'],
      ['btn-resume', 'BUTTON'],
      ['btn-stop', 'BUTTON'],
      ['rpm-value', 'OUTPUT'],
      ['rpm-state', 'SMALL'],
      ['throttle-measured', 'OUTPUT'],
      ['throttle-state', 'SMALL'],
      ['rpm-wave', 'CANVAS'],
      ['wave-meta', 'SMALL'],
      ['throttle-slider', 'INPUT'],
      ['throttle-form', 'FORM'],
      ['throttle-input', 'INPUT'],
      ['throttle-apply', 'BUTTON'],
      ['preset-15', 'BUTTON'],
      ['preset-75', 'BUTTON'],
      ['preset-85', 'BUTTON'],
      ['draft-status', 'DD'],
      ['coalesced-status', 'DD'],
      ['write-status', 'DD'],
      ['time-failure-status', 'DD'],
      ['btn-enqueue-50', 'BUTTON'],
      ['explicit-status', 'P'],
      ['btn-momentary', 'BUTTON'],
      ['momentary-status', 'P'],
    ];
    for (const [id, tag] of ids) {
      const el = new FakeElement(id, tag, this);
      if (id === 'preset-15') el.dataset['preset'] = '15';
      if (id === 'preset-75') el.dataset['preset'] = '75';
      if (id === 'preset-85') el.dataset['preset'] = '85';
      if (tag === 'BUTTON') el.type = 'button';
      this.elements.set(id, el);
    }
    const form = this.el('throttle-form');
    const apply = this.el('throttle-apply');
    const input = this.el('throttle-input');
    apply.type = 'submit';
    apply.form = form;
    input.form = form;
  }

  getElementById(id: string): FakeElement | null {
    return this.elements.get(id) ?? null;
  }

  el(id: string): FakeElement {
    const found = this.elements.get(id);
    if (!found) throw new Error(`missing fake element ${id}`);
    return found;
  }

  addEventListener(type: string, fn: Listener, options?: unknown): void {
    addEntry(this.captureListeners, type, fn, options);
  }

  removeEventListener(type: string, fn: Listener, options?: unknown): void {
    removeEntry(this.captureListeners, type, fn, options);
  }
}

const makeEngineVariables = (opts?: {
  connected?: boolean;
  connectionId?: number;
  incarnation?: string;
}) =>
  makeVariablesSummary([
    {
      name: 'Engine',
      connected: opts?.connected ?? true,
      connection_id: opts?.connectionId ?? (opts?.connected === false ? 0 : 1),
      incarnation: opts?.incarnation ?? 'inc-Engine-1',
      variables: [
        makeVarDef('engine.throttle', {
          type: 'real',
          role: 'input',
          writable: true,
          unit: '%',
          min: 0,
          max: 100,
        }),
        makeVarDef('engine.speed', {
          type: 'integer',
          role: 'output',
          writable: false,
          unit: 'rpm',
        }),
        makeVarDef('engine.mode', {
          type: 'integer',
          role: 'parameter',
          writable: true,
          min: 0,
          max: 3,
        }),
      ],
    },
  ]);

const ENGINE_VARIABLES = makeEngineVariables();

function watchIds(rig: Rig): number[] {
  const ids: number[] = [];
  for (const raw of rig.socket.sent) {
    if (typeof raw !== 'object' || raw === null) continue;
    const msg = raw as { type?: string; id?: number };
    if (msg.type === 'watch' && typeof msg.id === 'number') ids.push(msg.id);
  }
  return ids;
}

function decision(command: 'step' | 'resume', id: number, epoch: number, atMs?: number) {
  return {
    run_id: '1',
    command: { command },
    decision: {
      accepted: true,
      command,
      id,
      seq: 60,
      reason: null,
      message: null,
      time_epoch: epoch,
      ...(atMs === undefined ? {} : { at_ms: atMs }),
    },
  };
}

async function sendValues(
  rig: Rig,
  opts: {
    simMs: number;
    paused: boolean;
    holding?: boolean;
    throttle: number;
    speed: number | null;
    timeEpoch?: number;
    connectionId?: number;
    runId?: string;
  },
) {
  await rig.turn();
  const ids = watchIds(rig);
  if (ids.length === 0) throw new Error('expected at least one active watch id');
  const timeEpoch =
    opts.timeEpoch !== undefined ? opts.timeEpoch : opts.paused && !opts.holding ? 2 : undefined;
  return rig.deliver(
    ...ids.map((id) => ({
      ...makeValuesMsg(
        id,
        opts.simMs,
        opts.paused,
        {
          Engine: {
            sample_ms: opts.simMs,
            sample_ns: opts.simMs * 1_000_000,
            sample_seq: 1,
            sample_connection_id: opts.connectionId ?? 1,
            values: {
              'engine.throttle': opts.throttle,
              'engine.speed': opts.speed,
            },
          },
        },
        opts.runId ?? '1',
      ),
      sim_ns: opts.simMs * 1_000_000,
      holding: opts.holding ?? false,
      ...(timeEpoch !== undefined ? { time_epoch: timeEpoch } : {}),
    })),
  );
}

function mountDeps(ownsFront = false, extra?: { waveWindowMs?: number }) {
  return {
    watch,
    ActionError,
    createWaveforms,
    toWaveformSegments,
    createMomentary,
    bindMomentary,
    bindActionButton,
    bindNumberInput,
    ownsFront,
    ...extra,
  };
}

describe('custom HTML/CSS screen example and contracts', () => {
  const h = useFrontHarness();
  let screenMod: CustomScreenModule;

  beforeAll(async () => {
    screenMod = await loadCustomScreenModule();
  });

  it('enforces that VariableView.problem is Reason | null (no .outcome property)', () => {
    const checkType = (
      view: VariableView,
      err: ActionError,
    ): [Reason | null, 'refused' | 'unknown'] => {
      // @ts-expect-error VariableView.problem is Reason | null and does not have an .outcome field
      const forbidden = view.problem?.outcome;
      void forbidden;
      return [view.problem, err.outcome];
    };
    expect(typeof checkType).toBe('function');
  });

  it('deriveReadingState reads view.current_value directly (keeping 0 and false) and distinguishes ended, ended-error, offline, holding, and inactive', () => {
    const baseStatus = {
      link: 'online' as const,
      run: 'running' as const,
      run_id: '1',
      target: { instance: 'x', run_id: '1' },
      file: 'sim.yaml',
      result: null,
      problem: null,
    };
    const baseClock = { sim_ms: 100, speed: 1, actual_speed: 1, pacing: 'on-time' as const };
    const makeView = (overrides: Partial<VariableView>): VariableView => ({
      info: null,
      value: 0,
      current_value: 0,
      display_value: 75,
      pending_value: null,
      text: '0',
      unit: 'rpm',
      min: null,
      max: null,
      step: null,
      sample_ms: 100,
      sample_ns: 100_000_000n,
      sample_seq: 1n,
      peer_connected: true,
      stale: false,
      note: null,
      availability: 'active',
      can_write: false,
      why: null,
      writing: false,
      problem: null,
      condition: {
        kind: 'live',
        reading: {
          value: 0,
          simMs: 100,
          sampleMs: 100,
          sampleNs: 100_000_000n,
          sampleSeq: 1n,
          paused: false,
          holding: false,
        },
      },
      block: null,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
      ...overrides,
    });

    // 0 and false are valid measured values; display_value (75) is ignored.
    const zeroLive = screenMod.deriveReadingState(
      baseStatus,
      baseClock,
      makeView({ value: 0, current_value: 0 }),
    );
    expect(zeroLive.live).toBe(true);
    expect(zeroLive.current).toBe(true);
    expect(zeroLive.measuredValue).toBe(0);

    const falseLive = screenMod.deriveReadingState(
      baseStatus,
      baseClock,
      makeView({ value: false, current_value: false }),
    );
    expect(falseLive.current).toBe(true);
    expect(falseLive.measuredValue).toBe(false);

    // Resuming: current_value is null while lastValue preserves historical view.value.
    const resuming = screenMod.deriveReadingState(
      baseStatus,
      baseClock,
      makeView({
        value: 1000,
        current_value: null,
        condition: {
          kind: 'live',
          reading: {
            value: 1000,
            simMs: 100,
            sampleMs: 100,
            sampleNs: 100_000_000n,
            sampleSeq: 1n,
            paused: true,
            holding: false,
          },
        },
      }),
    );
    expect(resuming.kind).toBe('resuming');
    expect(resuming.live).toBe(false);
    expect(resuming.measuredValue).toBeNull();
    expect(resuming.lastValue).toBe(1000);

    // 0 ms initial hold is distinct from normal pause.
    const holding = screenMod.deriveReadingState(
      { ...baseStatus, run: 'paused' },
      { ...baseClock, sim_ms: 0 },
      makeView({
        value: 0,
        current_value: null,
        condition: {
          kind: 'paused',
          reading: {
            value: 0,
            simMs: 0,
            sampleMs: 0,
            sampleNs: 0n,
            sampleSeq: 1n,
            paused: true,
            holding: true,
          },
        },
      }),
    );
    expect(holding.kind).toBe('holding');
    expect(holding.initialHold).toBe(true);
    expect(holding.measuredValue).toBeNull();

    // Normal ended vs ended-error vs crashed vs offline (even if peer_connected is false).
    const endedOk = screenMod.deriveReadingState(
      {
        ...baseStatus,
        run: 'ended',
        result: { end: 'completed', scenario: null, ok: true, message: 'done' },
      },
      baseClock,
      makeView({ value: 2300, current_value: null, peer_connected: false }),
    );
    expect(endedOk.kind).toBe('ended');
    expect(endedOk.measuredValue).toBeNull();
    expect(endedOk.lastValue).toBe(2300);

    const endedErr = screenMod.deriveReadingState(
      {
        ...baseStatus,
        run: 'ended',
        result: { end: 'failed', scenario: 'failed', ok: false, message: 'boom' },
      },
      baseClock,
      makeView({ value: 2300, current_value: null, peer_connected: false }),
    );
    expect(endedErr.kind).toBe('ended-error');
    expect(endedErr.measuredValue).toBeNull();

    const crashed = screenMod.deriveReadingState(
      { ...baseStatus, run: 'crashed' },
      baseClock,
      makeView({ value: 2300, current_value: null }),
    );
    expect(crashed.kind).toBe('ended-error');
    expect(crashed.measuredValue).toBeNull();

    const inactive = screenMod.deriveReadingState(
      baseStatus,
      baseClock,
      makeView({ value: 1200, current_value: null, availability: 'inactive' }),
    );
    expect(inactive.current).toBe(false);
    expect(inactive.measuredValue).toBeNull();

    const offline = screenMod.deriveReadingState(
      { ...baseStatus, link: 'offline' },
      baseClock,
      makeView({ value: 1200, current_value: null }),
    );
    expect(offline.kind).toBe('disconnected');
    expect(offline.measuredValue).toBeNull();
  });

  it('copyPublicCanFrame explicitly materializes all 13 public fields of a LazyCanFrame', () => {
    const lazy = createLazyCanFrame(
      {
        seq: 7,
        atMs: 120,
        deltaMs: 10,
        netIdx: 0,
        id: 0x18fef100,
        flags: CAN_FLAG_EXTENDED,
        dlc: 8,
        dataHex: '0102030405060708',
      },
      ['J1939_CAN'],
    );
    const rawJson = JSON.parse(JSON.stringify(lazy)) as Record<string, unknown>;
    expect(rawJson['network']).toBeUndefined();
    expect(rawJson['idHex']).toBeUndefined();

    const copied = screenMod.copyPublicCanFrame(lazy);
    const roundTrip = JSON.parse(JSON.stringify(copied)) as CanFrame;
    const cloned = structuredClone(copied);
    for (const candidate of [roundTrip, cloned]) {
      expect(candidate).toEqual({
        seq: 7,
        atMs: 120,
        deltaMs: 10,
        network: 'J1939_CAN',
        id: 0x18fef100,
        idHex: '0x18FEF100',
        extended: true,
        rtr: false,
        fd: false,
        dlc: 8,
        dataHex: '0102030405060708',
        dataSpaced: '01 02 03 04 05 06 07 08',
        j1939: {
          pgn: 0xfef1,
          pgnHex: '0xFEF1',
          priority: 6,
          sa: 0x00,
          saHex: '0x00',
          da: null,
          daHex: null,
          daKind: 'none',
          pdu1: false,
        },
      });
    }
  });

  async function startRig(state: unknown) {
    const rig = await h.open();
    await rig.deliver(
      helloMsg({
        session: summary({ variables: ENGINE_VARIABLES }),
        allowed: serverAllowed(3, alreadyRunning),
      }),
      h.event(state),
      makeSynced(),
    );
    return rig;
  }

  it('15% -> 85% rapid preset operation coalesces so the final sent value is 85%', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 1200 });
      expect(doc.el('throttle-measured').textContent).toBe('20 %');
      expect(doc.el('rpm-value').textContent).toBe('1200 rpm');

      const p15 = doc.el('preset-15');
      const p85 = doc.el('preset-85');
      p15.dispatch('pointerdown');
      p15.dispatch('click');
      const firstWrite = rig.http.expectOne('api/write');
      expect(firstWrite.request.body).toMatchObject({
        writes: { Engine: { 'engine.throttle': 15 } },
      });

      p85.dispatch('pointerdown');
      p85.dispatch('click');
      expect(doc.el('coalesced-status').textContent).toBe('85 %');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);

      firstWrite.flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();
      const secondWrite = rig.http.expectOne('api/write');
      expect(secondWrite.request.body).toMatchObject({
        writes: { Engine: { 'engine.throttle': 85 } },
      });
      secondWrite.flush({ run_id: '1', operation: 2, all_queued: true });
      await rig.turn();
    } finally {
      dispose();
    }
  });

  it('bindNumberInput prevents Enter->blur->change double-send, allows intentional same-value re-apply, and supports Esc cancel', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 40, speed: 1600 });

      const input = doc.el('throttle-input');
      const form = doc.el('throttle-form');
      input.dispatch('focus');
      input.value = '40';
      input.dispatch('input');
      // Enter submits the form; trailing blur and change must NOT trigger a second write.
      input.dispatch('keydown', { key: 'Enter' });
      form.dispatch('submit');
      input.dispatch('blur', { relatedTarget: null });
      input.dispatch('change');
      const w1 = rig.http.expectOne('api/write');
      expect(w1.request.body).toMatchObject({ writes: { Engine: { 'engine.throttle': 40 } } });
      w1.flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);

      // Esc cancels an in-progress edit, restores 40, and sends 0 writes.
      input.dispatch('focus');
      input.value = '77';
      input.dispatch('input');
      input.dispatch('keydown', { key: 'Escape' });
      expect(input.value).toBe('40');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);

      // Intentionally re-submitting the same value (40) sends a fresh write.
      input.dispatch('focus');
      form.dispatch('submit');
      const w2 = rig.http.expectOne('api/write');
      expect(w2.request.body).toMatchObject({ writes: { Engine: { 'engine.throttle': 40 } } });
      w2.flush({ run_id: '1', operation: 2, all_queued: true });
      await rig.turn();
    } finally {
      dispose();
    }
  });

  it('normal Pause 10% -> 75% sends 0 writes during edit, discards on external Step with notification, and sends 1 write on same ManualInputs Step', async () => {
    const pausedAt200 = {
      ...pausedState(2, 200),
      paused_at_ns: 200_000_000,
      time_epoch: 2,
      holding: false,
    };
    const rig = await startRig(pausedAt200);
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    const otherManual = rig.front.createManualInputs();
    try {
      await sendValues(rig, {
        simMs: 200,
        paused: true,
        holding: false,
        throttle: 10,
        speed: 1000,
        timeEpoch: 2,
      });
      expect(doc.el('throttle-measured').textContent).toBe('10 %');
      expect(doc.el('rpm-value').textContent).toBe('1000 rpm');

      const p75 = doc.el('preset-75');
      p75.dispatch('pointerdown');
      p75.dispatch('click');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      expect(doc.el('draft-status').textContent).toContain('unsent 75 %');

      // Another screen's Step discards this screen's draft without sending it.
      const otherStep = otherManual.step(10);
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      rig.http.expectOne('api/time').flush(decision('step', 1, 3, 210));
      await rig.deliver(
        h.event(commandEvent(50, 'step', 1, { at_ms: 210, time_epoch: 3 })),
        h.event({
          ...pausedState(3, 210),
          paused_at_ns: 210_000_000,
          time_epoch: 3,
          holding: false,
        }),
      );
      await otherStep;
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      expect(doc.el('draft-status').textContent).toContain('discarded');

      // Re-edit and step via THIS screen's Step 10 ms: 1 write POST, then 1 time POST.
      p75.dispatch('pointerdown');
      p75.dispatch('click');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      const stepBtn = doc.el('btn-step-10');
      stepBtn.dispatch('pointerdown');
      stepBtn.dispatch('click');
      const batchWrite = rig.http.expectOne('api/write');
      expect(batchWrite.request.body).toMatchObject({
        writes: { Engine: { 'engine.throttle': 75 } },
      });
      batchWrite.flush({ run_id: '1', operation: 3, all_queued: true });
      await rig.turn();

      const timeReq = rig.http.expectOne('api/time');
      expect(timeReq.request.body).toMatchObject({ command: 'step', ms: 10 });
      timeReq.flush(decision('step', 2, 4, 220));
      await rig.deliver(
        h.event(commandEvent(60, 'step', 2, { at_ms: 220, time_epoch: 4 })),
        h.event({
          ...pausedState(4, 220),
          paused_at_ns: 220_000_000,
          time_epoch: 4,
          holding: false,
        }),
      );
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
    } finally {
      otherManual.close();
      dispose();
    }
  });

  it('blocks mis-targeted commits when Run or ECU generation/connection changes mid-press', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 1200 });

      // 1. ECU connection/generation change between press and click on preset & enqueue: 0 writes.
      const p75 = doc.el('preset-75');
      const enqBtn = doc.el('btn-enqueue-50');
      p75.dispatch('pointerdown');
      enqBtn.dispatch('pointerdown');
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeEngineVariables({
          connected: true,
          connectionId: 2,
          incarnation: 'inc-Engine-2',
        }),
      });
      p75.dispatch('click');
      enqBtn.dispatch('click');
      await rig.turn();
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);

      // 2. Run replacement between press and click on Pause: 0 time POSTs.
      const pauseBtn = doc.el('btn-pause');
      pauseBtn.dispatch('pointerdown');
      await rig.deliver({
        type: 'session',
        session: summary({
          id: '2',
          launcher_state: stateEvent(1),
          variables: makeEngineVariables({
            connected: true,
            connectionId: 1,
            incarnation: 'inc-Engine-run2',
          }),
        }),
      });
      pauseBtn.dispatch('click');
      await rig.turn();
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/time'))).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  it('distinguishes 0 ms initial hold (holding) from normal pause and separates receipt from interrupted wait', async () => {
    const holdAtZero = {
      ...pausedState(1, 0),
      phase: 'waiting',
      paused_at_ns: 0,
      time_epoch: 1,
      holding: true,
    };
    const rig = await startRig(holdAtZero);
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, {
        simMs: 0,
        paused: true,
        holding: true,
        throttle: 20,
        speed: 0,
      });
      expect(doc.el('rpm-state').textContent).toContain('holding');
      expect(doc.el('rpm-value').textContent).toBe('—');

      const enqBtn = doc.el('btn-enqueue-50');
      enqBtn.dispatch('pointerdown');
      enqBtn.dispatch('click');
      const enqReq = rig.http.expectOne('api/write');
      enqReq.flush({ run_id: '1', operation: 9, all_queued: true });
      await rig.turn();
      expect(doc.el('explicit-status').textContent).toContain('queued #9');
      expect(doc.el('explicit-status').textContent).not.toContain('applied #9');

      await rig.deliver(h.event(stateEvent(2, { paused: false, holding: false })));
      await sendValues(rig, {
        simMs: 100,
        paused: false,
        holding: false,
        throttle: 20,
        speed: 1200,
      });
      enqBtn.dispatch('pointerdown');
      enqBtn.dispatch('click');
      const enqReq2 = rig.http.expectOne('api/write');
      enqReq2.flush({ run_id: '1', operation: 10, all_queued: true });
      await rig.turn();
      expect(doc.el('explicit-status').textContent).toContain('queued #10');

      rig.socket.close();
      await rig.turn();
      expect(doc.el('explicit-status').textContent).toContain('queued #10');
      expect(doc.el('explicit-status').textContent).toContain('unknown');
      expect(doc.el('explicit-status').textContent).not.toContain('applied #10');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  it('closes front only for owners, keeps allowed Stop operable offline, and leaves zero leaked listeners across remount', async () => {
    const fake = new FakeWebSockets();
    const http = new FakeHttp();
    const p = connectWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      waitForSync: false,
      http: http.transport,
      socket: fake.factory,
      answerTimeoutMs: 1000,
    });
    http.expectOne('api/app').flush(h.app());
    const front = await p;
    const socket = fake.last();
    socket.open();
    const closeSpy = vi.spyOn(front, 'close');

    socket.send(
      helloMsg({
        stream_seq: 1,
        session: summary({ launcher_state: stateEvent(1), variables: ENGINE_VARIABLES }),
        allowed: serverAllowed(1, alreadyRunning, ok, refusal('not-stopping', 'stop first')),
        runtime: defaultRuntime,
      }),
    );
    socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 10 });
    await vi.advanceTimersByTimeAsync(100);

    const doc = new FakeDocument();
    const disposeBorrowed = screenMod.mountCustomScreen(front, doc, mountDeps(false));

    socket.close();
    await vi.advanceTimersByTimeAsync(100);
    expect(doc.el('link-state').textContent).toBe('offline');
    expect(doc.el('btn-start').disabled).toBe(true);
    expect(doc.el('btn-pause').disabled).toBe(true);
    expect(doc.el('btn-step-10').disabled).toBe(true);
    expect(doc.el('btn-resume').disabled).toBe(true);
    expect(doc.el('btn-enqueue-50').disabled).toBe(true);
    expect(doc.el('btn-stop').disabled).toBe(false);

    const stopBtn = doc.el('btn-stop');
    stopBtn.dispatch('pointerdown');
    stopBtn.dispatch('click');
    const stopReq = http.expectOne('api/stop-session');
    expect(stopReq.request.body).toMatchObject({ instance: 'x', run_id: '1', force: false });
    stopReq.flush({ instance: 'x', run_id: '1' });
    await vi.advanceTimersByTimeAsync(0);

    // Borrowed teardown must NOT close front and must remove all button/form/capture listeners.
    disposeBorrowed();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(doc.el('btn-stop').listenerCount('click')).toBe(0);
    expect(doc.el('throttle-form').listenerCount('submit')).toBe(0);
    expect(doc.captureListeners.get('pointerdown')?.size ?? 0).toBe(0);
    expect(doc.windowListeners.get('keydown')?.size ?? 0).toBe(0);

    // Remount on the SAME doc after reconnect: single write per click (zero duplicate subscriptions).
    await vi.advanceTimersByTimeAsync(1000);
    const reconnected = fake.last();
    reconnected.open();
    reconnected.send(
      helloMsg({
        stream_seq: 1,
        session: summary({ launcher_state: stateEvent(2), variables: ENGINE_VARIABLES }),
        allowed: serverAllowed(2, alreadyRunning),
        runtime: defaultRuntime,
      }),
    );
    reconnected.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 11 });
    await vi.advanceTimersByTimeAsync(100);

    const disposeRemounted = screenMod.mountCustomScreen(front, doc, mountDeps(false));
    await vi.advanceTimersByTimeAsync(100);
    doc.el('preset-15').dispatch('pointerdown');
    doc.el('preset-15').dispatch('click');
    const writes = http.requests.filter((r) => r.request.path.endsWith('api/write'));
    expect(writes).toHaveLength(1);
    writes[0]!.flush({ run_id: '1', operation: 2, all_queued: true });
    await vi.advanceTimersByTimeAsync(0);
    disposeRemounted();
    expect(closeSpy).not.toHaveBeenCalled();

    // Owner screen teardown MUST close front.
    const doc2 = new FakeDocument();
    const disposeOwned = screenMod.mountCustomScreen(front, doc2, mountDeps(true));
    disposeOwned();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(launcherAllowed().stop.ok).toBe(true);
  });

  it('bindRange slider 15% -> 85% rapid input coalesces and waveform draws contiguous polylines and clears on Run 2', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 1200 });
      await sendValues(rig, { simMs: 900, paused: false, throttle: 20, speed: 600 });
      const wave = doc.el('rpm-wave');
      expect(wave.drawnPolylines).toHaveLength(1);
      expect(wave.drawnPolylines[0]).toHaveLength(2);
      expect(wave.drawnRects).toHaveLength(0);

      const slider = doc.el('throttle-slider');
      slider.dispatch('pointerdown');
      slider.value = '15';
      slider.dispatch('input');
      const w1 = rig.http.expectOne('api/write');
      expect(w1.request.body).toMatchObject({ writes: { Engine: { 'engine.throttle': 15 } } });

      slider.value = '85';
      slider.dispatch('input');
      slider.dispatch('change');
      expect(doc.el('coalesced-status').textContent).toBe('85 %');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);

      w1.flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();
      const w2 = rig.http.expectOne('api/write');
      expect(w2.request.body).toMatchObject({ writes: { Engine: { 'engine.throttle': 85 } } });
      w2.flush({ run_id: '1', operation: 2, all_queued: true });
      await rig.turn();

      // Restarting Run 2 at 0 ms initial hold clears old slider/input/measured/wave state.
      await rig.deliver({
        type: 'session',
        session: summary({
          id: '2',
          state: 'paused',
          phase: 'waiting',
          launcher_state: {
            ...pausedState(1, 0),
            phase: 'waiting',
            paused_at_ns: 0,
            time_epoch: 1,
            holding: true,
          },
          variables: makeEngineVariables({
            connected: true,
            connectionId: 1,
            incarnation: 'inc-Engine-run2',
          }),
        }),
      });
      await rig.turn();
      expect(doc.el('rpm-value').textContent).toBe('—');
      expect(doc.el('throttle-measured').textContent).toBe('—');
      expect(doc.el('throttle-input').value).toBe('');
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(0);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  it('requires deps.toWaveformSegments on mount and clips waveforms via SDK toWaveformSegments without bridging null samples', async () => {
    expect(Object.keys(screenMod).sort()).toEqual([
      'SPEED_REF',
      'THROTTLE_REF',
      'copyPublicCanFrame',
      'deriveInputState',
      'deriveReadingState',
      'mountCustomScreen',
      'summarizeStepFailure',
    ]);

    const rig = await startRig(stateEvent(1));
    const missingDoc = new FakeDocument();
    const { toWaveformSegments: _omitted, ...depsWithoutSegments } = mountDeps();
    void _omitted;
    expect(() =>
      screenMod.mountCustomScreen(
        rig.front,
        missingDoc,
        depsWithoutSegments as Parameters<CustomScreenModule['mountCustomScreen']>[2],
      ),
    ).toThrow(TypeError);
    expect(missingDoc.el('btn-start').listenerCount('click')).toBe(0);

    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(
      rig.front,
      doc,
      mountDeps(false, { waveWindowMs: 500 }),
    );
    const invalidWindowDoc = new FakeDocument();
    const disposeInvalidWindow = screenMod.mountCustomScreen(
      rig.front,
      invalidWindowDoc,
      mountDeps(false, { waveWindowMs: 0 }),
    );
    try {
      // Valid 0 rpm sample stays in a contiguous polyline with 200 ms.
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 0 });
      await sendValues(rig, { simMs: 200, paused: false, throttle: 20, speed: 1200 });
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);
      expect(invalidWindowDoc.el('rpm-wave').drawnPolylines).toHaveLength(0);
      expect(invalidWindowDoc.el('rpm-wave').drawnRects).toHaveLength(0);

      // A null sample splits the curve without bridging across 200 -> 400.
      await sendValues(rig, { simMs: 300, paused: false, throttle: 20, speed: null });
      await sendValues(rig, { simMs: 400, paused: false, throttle: 20, speed: 1200 });
      await sendValues(rig, { simMs: 500, paused: false, throttle: 20, speed: 1200 });
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnPolylines[1]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);
      expect(doc.el('wave-meta').textContent).toContain('2 segs');

      // Advancing to 850 ms with waveWindowMs=500 clips [100, 200] out of [350, 850].
      await sendValues(rig, { simMs: 850, paused: false, throttle: 20, speed: 1200 });
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(3);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);
      expect(doc.el('wave-meta').textContent).toContain('1 segs');
    } finally {
      disposeInvalidWindow();
      dispose();
    }
  });

  it('splits waveform across ECU stop, same-name restart, and WS disconnect even when RPM returns to the exact same value, and preserves 0 rpm', async () => {
    const fake = new FakeWebSockets();
    const http = new FakeHttp();
    const p = connectWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      waitForSync: false,
      http: http.transport,
      socket: fake.factory,
      answerTimeoutMs: 1000,
    });
    http.expectOne('api/app').flush(h.app());
    const front = await p;
    const sock1 = fake.last();
    sock1.open();
    sock1.send(
      helloMsg({
        stream_seq: 1,
        session: summary({ launcher_state: stateEvent(1), variables: ENGINE_VARIABLES }),
        allowed: serverAllowed(1, alreadyRunning),
        runtime: defaultRuntime,
      }),
    );
    sock1.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 10 });
    await vi.advanceTimersByTimeAsync(100);

    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(front, doc, mountDeps(true));
    const sendOn = async (
      sock: ReturnType<FakeWebSockets['last']>,
      simMs: number,
      speed: number,
      connectionId: number,
    ) => {
      await vi.advanceTimersByTimeAsync(60);
      const ids: number[] = [];
      for (const raw of sock.sent) {
        if (typeof raw !== 'object' || raw === null) continue;
        const msg = raw as { type?: string; id?: number };
        if (msg.type === 'watch' && typeof msg.id === 'number') ids.push(msg.id);
      }
      for (const id of ids) {
        sock.send({
          ...makeValuesMsg(id, simMs, false, {
            Engine: {
              sample_ms: simMs,
              sample_ns: simMs * 1_000_000,
              sample_seq: 1,
              sample_connection_id: connectionId,
              values: { 'engine.throttle': 20, 'engine.speed': speed },
            },
          }),
          sim_ns: simMs * 1_000_000,
          holding: false,
        });
      }
      await vi.advanceTimersByTimeAsync(60);
    };

    try {
      // 1. Valid 0 rpm followed by 1200 rpm forms 1 contiguous polyline.
      await sendOn(sock1, 100, 0, 1);
      expect(doc.el('rpm-value').textContent).toBe('0 rpm');
      expect(doc.el('rpm-value').dataset['current']).toBe('true');
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(0);

      await sendOn(sock1, 200, 1200, 1);
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);

      // 2. ECU stop + same-name restart with exact same value (1200 rpm): leaves a blank gap!
      sock1.send({
        type: 'variables',
        stream_seq: 3,
        run_id: '1',
        variables: makeEngineVariables({
          connected: false,
          connectionId: 0,
          incarnation: 'inc-Engine-1',
        }),
      });
      await vi.advanceTimersByTimeAsync(60);
      expect(doc.el('rpm-value').textContent).toBe('—');
      expect(doc.el('rpm-value').dataset['current']).toBe('false');

      sock1.send({
        type: 'variables',
        stream_seq: 4,
        run_id: '1',
        variables: makeEngineVariables({
          connected: true,
          connectionId: 2,
          incarnation: 'inc-Engine-2',
        }),
      });
      await vi.advanceTimersByTimeAsync(60);
      await sendOn(sock1, 500, 1200, 2);
      // Isolated first post-restart point is a dot; pre-stop segment stays separate (no bridge!).
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(1);

      await sendOn(sock1, 600, 1200, 2);
      // Now 2 distinct polylines (100->200 and 500->600), zero bridge across 200->500!
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnPolylines[1]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);
      expect(doc.el('wave-meta').textContent).toContain('2 segs');

      // 3. WS disconnect clears canvas; reconnect at exact same value (1200 rpm) starts a 3rd segment!
      sock1.close();
      await vi.advanceTimersByTimeAsync(100);
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(0);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1000);
      const sock2 = fake.last();
      sock2.open();
      sock2.send(
        helloMsg({
          stream_seq: 1,
          session: summary({
            launcher_state: stateEvent(2),
            variables: makeEngineVariables({
              connected: true,
              connectionId: 2,
              incarnation: 'inc-Engine-2',
            }),
          }),
          allowed: serverAllowed(2, alreadyRunning),
          runtime: defaultRuntime,
        }),
      );
      sock2.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 11 });
      await vi.advanceTimersByTimeAsync(100);

      await sendOn(sock2, 900, 1200, 2);
      await sendOn(sock2, 1000, 1200, 2);
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(3);
      expect(doc.el('wave-meta').textContent).toContain('3 segs');
    } finally {
      dispose();
    }
  });

  it('handles trailing pre-stop values delivered with/after variables(connected=false) without spurious pre-stop split or gap bridging', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      // Pre-stop samples at 2450 ms and 2500 ms (both 800 rpm).
      await sendValues(rig, {
        simMs: 2450,
        paused: false,
        throttle: 0,
        speed: 800,
        connectionId: 1,
      });
      await sendValues(rig, {
        simMs: 2500,
        paused: false,
        throttle: 0,
        speed: 800,
        connectionId: 1,
      });
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);

      // Same-batch / trailing pre-stop values sample at 2550 ms delivered alongside variables(connected=false).
      const ids = watchIds(rig);
      expect(ids.length).toBeGreaterThan(0);
      await rig.deliver(
        {
          type: 'variables',
          run_id: '1',
          variables: makeEngineVariables({
            connected: false,
            connectionId: 0,
            incarnation: 'inc-Engine-1',
          }),
        },
        ...ids.map((id) => ({
          ...makeValuesMsg(id, 2550, false, {
            Engine: {
              sample_ms: 2550,
              sample_ns: 2_550_000_000,
              sample_seq: 1,
              sample_connection_id: 1,
              values: { 'engine.throttle': 0, 'engine.speed': 800 },
            },
          }),
          sim_ns: 2_550_000_000,
          holding: false,
        })),
      );
      await rig.turn();

      // Zero spurious split between 2500 -> 2550: all 3 pre-stop points stay in 1 polyline.
      expect(doc.el('rpm-value').textContent).toBe('—');
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(3);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);

      // Restart Engine after a 1555 ms gap and deliver post-restart samples at 4105 ms and 4155 ms (same 800 rpm).
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeEngineVariables({
          connected: true,
          connectionId: 2,
          incarnation: 'inc-Engine-2',
        }),
      });
      await sendValues(rig, {
        simMs: 4105,
        paused: false,
        throttle: 0,
        speed: 800,
        connectionId: 2,
      });
      expect(doc.el('rpm-value').textContent).toBe('800 rpm');
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(3);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(1);

      await sendValues(rig, {
        simMs: 4155,
        paused: false,
        throttle: 0,
        speed: 800,
        connectionId: 2,
      });
      // Exactly 2 distinct polylines: [2450, 2500, 2550] and [4105, 4155], zero bridge across 2550 -> 4105!
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(3);
      expect(doc.el('rpm-wave').drawnPolylines[1]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);
      expect(doc.el('wave-meta').textContent).toContain('2 segs');
      expect(doc.el('rpm-wave').drawnPolylines[0]![2]![0]).toBeLessThan(
        doc.el('rpm-wave').drawnPolylines[1]![0]![0],
      );

      // Rapid same-name restart where peer change + fresh sample arrive in one WS batch (no offline render).
      await rig.deliver(
        {
          type: 'variables',
          run_id: '1',
          variables: makeEngineVariables({
            connected: true,
            connectionId: 3,
            incarnation: 'inc-Engine-3',
          }),
        },
        ...ids.map((id) => ({
          ...makeValuesMsg(id, 5500, false, {
            Engine: {
              sample_ms: 5500,
              sample_ns: 5_500_000_000,
              sample_seq: 1,
              sample_connection_id: 3,
              values: { 'engine.throttle': 0, 'engine.speed': 800 },
            },
          }),
          sim_ns: 5_500_000_000,
          holding: false,
        })),
      );
      await rig.turn();
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(1);
      expect(doc.el('wave-meta').textContent).toContain('3 segs');
    } finally {
      dispose();
    }
  });

  it('splits strictly at pre-stop boundary when post-restart values(cid: 3) arrive before variables(connected: true, cid: 3)', async () => {
    const rig = await startRig(stateEvent(1));
    await rig.deliver({
      type: 'variables',
      run_id: '1',
      variables: makeEngineVariables({
        connected: true,
        connectionId: 2,
        incarnation: 'inc-Engine-2',
      }),
    });
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, {
        simMs: 650,
        paused: false,
        throttle: 0,
        speed: 800,
        connectionId: 2,
      });
      await sendValues(rig, {
        simMs: 700,
        paused: false,
        throttle: 0,
        speed: 800,
        connectionId: 2,
      });
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);

      // stopPeer disconnects Engine while keeping connection_id: 2 on variables.
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeEngineVariables({
          connected: false,
          connectionId: 2,
          incarnation: 'inc-Engine-2',
        }),
      });
      await rig.turn();
      expect(doc.el('rpm-value').textContent).toBe('—');

      // Defect 1A wire order: startPeer's first values(sample_ms: 2105, cid: 3) arrives BEFORE variables(connected: true, cid: 3).
      await sendValues(rig, {
        simMs: 2105,
        paused: false,
        throttle: 0,
        speed: 800,
        connectionId: 3,
      });
      // Break must already be recorded strictly after 700 (pre-stop [650, 700] stays 1 polyline, 2105 is isolated dot).
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(1);

      // ~24 ms later, variables(connected: true, cid: 3) arrives, followed by values(2125, cid: 3).
      await rig.deliver({
        type: 'variables',
        run_id: '1',
        variables: makeEngineVariables({
          connected: true,
          connectionId: 3,
          incarnation: 'inc-Engine-3',
        }),
      });
      await rig.turn();
      await sendValues(rig, {
        simMs: 2125,
        paused: false,
        throttle: 0,
        speed: 800,
        connectionId: 3,
      });
      // Exactly 2 polylines ([650, 700] and [2105, 2125]): zero bridge across 700 -> 2105 and zero spurious break at 2105!
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnPolylines[1]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);
      expect(doc.el('wave-meta').textContent).toContain('2 segs');
    } finally {
      dispose();
    }
  });

  it('splits strictly at pre-disconnect boundary when WS reconnect delivers multiple values frames before first live render', async () => {
    const fake = new FakeWebSockets();
    const http = new FakeHttp();
    const p = connectWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      waitForSync: false,
      http: http.transport,
      socket: fake.factory,
      answerTimeoutMs: 1000,
    });
    http.expectOne('api/app').flush(h.app());
    const front = await p;
    const sock1 = fake.last();
    sock1.open();
    sock1.send(
      helloMsg({
        stream_seq: 1,
        session: summary({ launcher_state: stateEvent(1), variables: ENGINE_VARIABLES }),
        allowed: serverAllowed(1, alreadyRunning),
        runtime: defaultRuntime,
      }),
    );
    sock1.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 10 });
    await vi.advanceTimersByTimeAsync(100);

    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(front, doc, mountDeps(true));
    const watchIdsOf = (sock: ReturnType<FakeWebSockets['last']>) => {
      const ids: number[] = [];
      for (const raw of sock.sent) {
        if (typeof raw !== 'object' || raw === null) continue;
        const msg = raw as { type?: string; id?: number };
        if (msg.type === 'watch' && typeof msg.id === 'number') ids.push(msg.id);
      }
      return ids;
    };
    const sendFrame = (
      sock: ReturnType<FakeWebSockets['last']>,
      simMs: number,
      speed: number,
      connectionId: number,
    ) => {
      for (const id of watchIdsOf(sock)) {
        sock.send({
          ...makeValuesMsg(id, simMs, false, {
            Engine: {
              sample_ms: simMs,
              sample_ns: simMs * 1_000_000,
              sample_seq: 1,
              sample_connection_id: connectionId,
              values: { 'engine.throttle': 0, 'engine.speed': speed },
            },
          }),
          sim_ns: simMs * 1_000_000,
          holding: false,
        });
      }
    };

    try {
      await vi.advanceTimersByTimeAsync(60);
      sendFrame(sock1, 1150, 800, 1);
      await vi.advanceTimersByTimeAsync(60);
      sendFrame(sock1, 1200, 800, 1);
      await vi.advanceTimersByTimeAsync(60);
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);

      // WS drops after 1200 ms.
      sock1.close();
      await vi.advanceTimersByTimeAsync(100);
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(0);

      // Reconnect delivers hello + synced + 2 post-reconnect values frames (2520, 2570) in the same burst before live render.
      await vi.advanceTimersByTimeAsync(1000);
      const sock2 = fake.last();
      sock2.open();
      sock2.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: stateEvent(2), variables: ENGINE_VARIABLES }),
          allowed: serverAllowed(2, alreadyRunning),
          runtime: defaultRuntime,
        }),
      );
      sock2.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 11 });
      sendFrame(sock2, 2520, 800, 1);
      sendFrame(sock2, 2570, 800, 1);
      await vi.advanceTimersByTimeAsync(100);

      // Exactly 2 polylines: [1150, 1200] and [2520, 2570] (zero bridge across 1200 -> 2520, zero split between 2520 and 2570!).
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnPolylines[1]).toHaveLength(2);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);
      expect(doc.el('wave-meta').textContent).toContain('2 segs');
    } finally {
      dispose();
    }
  });

  it('keeps a single continuous waveform segment across Pause (awaiting-stop-point) and Resume (resuming) without disconnect', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 1200 });
      await sendValues(rig, { simMs: 200, paused: false, throttle: 20, speed: 1200 });
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(2);

      // Pause transition: awaiting-stop-point (current_value briefly null) -> confirmed paused sample at 250 ms.
      await rig.deliver(
        h.event({
          ...pausedState(2, 250),
          paused_at_ns: 250_000_000,
          time_epoch: 2,
          holding: false,
        }),
      );
      await rig.turn();
      expect(doc.el('rpm-state').textContent).toContain('awaiting-stop-point');
      await sendValues(rig, {
        simMs: 250,
        paused: true,
        holding: false,
        throttle: 20,
        speed: 1200,
        timeEpoch: 2,
      });
      expect(doc.el('rpm-state').textContent).toContain('paused ·');
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(3);

      // Resume transition: resuming (current_value briefly null) -> running sample at 300 ms.
      await rig.deliver(h.event(stateEvent(3, { paused: false, holding: false, time_epoch: 3 })));
      await rig.turn();
      expect(doc.el('rpm-state').textContent).toContain('resuming');
      await sendValues(rig, {
        simMs: 300,
        paused: false,
        holding: false,
        throttle: 20,
        speed: 1200,
        timeEpoch: 3,
      });
      expect(doc.el('rpm-wave').drawnPolylines).toHaveLength(1);
      expect(doc.el('rpm-wave').drawnPolylines[0]).toHaveLength(4);
      expect(doc.el('rpm-wave').drawnRects).toHaveLength(0);
      expect(doc.el('wave-meta').textContent).toContain('1 segs');
    } finally {
      dispose();
    }
  });

  it('recovers full control when mounted mid-run (page reload simulation) with zero accidental starts or writes', async () => {
    const rig = await startRig(stateEvent(1));
    // Fresh screen mounted while Run 1 is ALREADY running (no front.run.start() called by this screen).
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, { simMs: 300, paused: false, throttle: 35, speed: 1500 });

      // Zero accidental POST /api/run or POST /api/write on mount.
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/run'))).toHaveLength(0);
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);

      // Controls recovered from front.controls / front.status / front.variable().
      expect(doc.el('run-state').textContent).toBe('running');
      expect(doc.el('rpm-value').textContent).toBe('1500 rpm');
      expect(doc.el('throttle-measured').textContent).toBe('35 %');
      expect(doc.el('btn-start').disabled).toBe(true);
      expect(doc.el('btn-pause').disabled).toBe(false);
      expect(doc.el('btn-stop').disabled).toBe(false);

      // Pause works without a saved RunHandle.
      doc.el('btn-pause').dispatch('pointerdown');
      doc.el('btn-pause').dispatch('click');
      const pauseReq = rig.http.expectOne('api/time');
      expect(pauseReq.request.body).toMatchObject({ command: 'pause', run_id: '1' });
      pauseReq.flush({
        run_id: '1',
        command: { command: 'pause' },
        decision: { accepted: true, command: 'pause', id: 1, seq: 61, time_epoch: 2 },
      });
      await rig.deliver(
        h.event({
          ...pausedState(2, 310),
          paused_at_ns: 310_000_000,
          time_epoch: 2,
          holding: false,
        }),
      );
      await sendValues(rig, {
        simMs: 310,
        paused: true,
        holding: false,
        throttle: 35,
        speed: 1500,
        timeEpoch: 2,
      });
      expect(doc.el('run-state').textContent).toBe('paused');
      expect(doc.el('btn-step-10').disabled).toBe(false);
      expect(doc.el('btn-resume').disabled).toBe(false);

      // Stage throttle edit while paused -> Step sends 1 write + 1 step.
      doc.el('preset-75').dispatch('pointerdown');
      doc.el('preset-75').dispatch('click');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      doc.el('btn-step-10').dispatch('pointerdown');
      doc.el('btn-step-10').dispatch('click');
      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toMatchObject({
        writes: { Engine: { 'engine.throttle': 75 } },
      });
      writeReq.flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();
      const stepReq = rig.http.expectOne('api/time');
      expect(stepReq.request.body).toMatchObject({ command: 'step', ms: 10, run_id: '1' });
      stepReq.flush(decision('step', 2, 3, 320));
      await rig.deliver(
        h.event(commandEvent(62, 'step', 2, { at_ms: 320, time_epoch: 3 })),
        h.event({
          ...pausedState(3, 320),
          paused_at_ns: 320_000_000,
          time_epoch: 3,
          holding: false,
        }),
      );

      // Stop works cleanly via front.run.stop({ target: pin.target }).
      doc.el('btn-stop').dispatch('pointerdown');
      doc.el('btn-stop').dispatch('click');
      const stopReq = rig.http.expectOne('api/stop-session');
      expect(stopReq.request.body).toMatchObject({ instance: 'x', run_id: '1', force: false });
      stopReq.flush({ instance: 'x', run_id: '1' });
      await rig.turn();
    } finally {
      dispose();
    }
  });

  it('normal Pause 10% -> 75% via bindRange slider sends 0 writes on edit and 1 write on Resume', async () => {
    const pausedAt200 = {
      ...pausedState(2, 200),
      paused_at_ns: 200_000_000,
      time_epoch: 2,
      holding: false,
    };
    const rig = await startRig(pausedAt200);
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, {
        simMs: 200,
        paused: true,
        holding: false,
        throttle: 10,
        speed: 1000,
        timeEpoch: 2,
      });

      const slider = doc.el('throttle-slider');
      slider.dispatch('pointerdown');
      slider.value = '10';
      slider.dispatch('input');
      slider.value = '75';
      slider.dispatch('input');
      slider.dispatch('change');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      expect(doc.el('draft-status').textContent).toContain('unsent 75 %');

      const resumeBtn = doc.el('btn-resume');
      resumeBtn.dispatch('pointerdown');
      resumeBtn.dispatch('click');
      const batchWrite = rig.http.expectOne('api/write');
      expect(batchWrite.request.body).toMatchObject({
        writes: { Engine: { 'engine.throttle': 75 } },
      });
      batchWrite.flush({ run_id: '1', operation: 5, all_queued: true });
      await rig.turn();

      const timeReq = rig.http.expectOne('api/time');
      expect(timeReq.request.body).toMatchObject({ command: 'resume' });
      timeReq.flush(decision('resume', 3, 3));
      await rig.deliver(
        h.event(commandEvent(70, 'resume', 3, { time_epoch: 3 })),
        h.event(stateEvent(3, { paused: false, holding: false, time_epoch: 3 })),
      );
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  it('momentary write rejection stays visible across subsequent renders and never shows pressed', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 1200 });

      const momBtn = doc.el('btn-momentary');
      momBtn.dispatch('pointerdown');
      const onReq = rig.http.expectOne('api/write');
      expect(onReq.request.body).toMatchObject({ writes: { Engine: { 'engine.throttle': 80 } } });
      onReq.flush(
        { error: { code: 'peer-busy', message: 'busy right now' } },
        { status: 409, statusText: 'Conflict' },
      );
      await rig.turn();

      expect(doc.el('momentary-status').textContent).toContain('momentary error');
      expect(doc.el('momentary-status').textContent).toContain('peer-busy');
      expect(doc.el('momentary-status').textContent).not.toContain('pressed (80 %)');

      await sendValues(rig, { simMs: 150, paused: false, throttle: 20, speed: 1200 });
      await sendValues(rig, { simMs: 200, paused: false, throttle: 20, speed: 1200 });
      expect(doc.el('momentary-status').textContent).toContain('momentary error');
      expect(doc.el('momentary-status').textContent).toContain('peer-busy');
      expect(doc.el('momentary-status').textContent).not.toContain('pressed (80 %)');
    } finally {
      dispose();
    }
  });

  it('bindNumberInput invalidates stale mid-edit pause pin across epoch change and restores value', async () => {
    const pausedAt200 = {
      ...pausedState(2, 200),
      paused_at_ns: 200_000_000,
      time_epoch: 2,
      holding: false,
    };
    const rig = await startRig(pausedAt200);
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    const otherManual = rig.front.createManualInputs();
    try {
      await sendValues(rig, {
        simMs: 200,
        paused: true,
        holding: false,
        throttle: 10,
        speed: 1000,
        timeEpoch: 2,
      });

      const input = doc.el('throttle-input');
      const applyBtn = doc.el('throttle-apply');
      const form = doc.el('throttle-form');

      input.dispatch('focus');
      input.dispatch('keydown', { key: '7' });
      input.value = '7';
      input.dispatch('input');

      const otherStep = otherManual.step(10);
      rig.http.expectOne('api/time').flush(decision('step', 1, 3, 210));
      await rig.deliver(
        h.event(commandEvent(50, 'step', 1, { at_ms: 210, time_epoch: 3 })),
        h.event({
          ...pausedState(3, 210),
          paused_at_ns: 210_000_000,
          time_epoch: 3,
          holding: false,
        }),
      );
      await otherStep;

      // bindNumberInput restores '10' and blocks trailing digit / stale submit.
      expect(input.value).toBe('10');
      const trailingKey = input.dispatch('keydown', { key: '5' });
      expect(trailingKey.defaultPrevented).toBe(true);
      input.value = '75';
      input.dispatch('input');
      expect(input.value).toBe('10');
      form.dispatch('submit');
      expect(doc.el('draft-status').textContent).toBe('none');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);

      // Start an edit while running, abandon via blur, then pause and click Apply: fresh pause pin succeeds.
      await rig.deliver(h.event(stateEvent(4, { paused: false, holding: false, time_epoch: 4 })));
      await sendValues(rig, {
        simMs: 250,
        paused: false,
        holding: false,
        throttle: 10,
        speed: 1000,
        timeEpoch: 4,
      });
      input.dispatch('focus');
      input.dispatch('keydown', { key: '7' });
      input.value = '75';
      input.dispatch('blur', { relatedTarget: null });
      await vi.advanceTimersByTimeAsync(0);

      await rig.deliver(
        h.event({
          ...pausedState(5, 300),
          paused_at_ns: 300_000_000,
          time_epoch: 5,
          holding: false,
        }),
      );
      await sendValues(rig, {
        simMs: 300,
        paused: true,
        holding: false,
        throttle: 10,
        speed: 1000,
        timeEpoch: 5,
      });
      input.dispatch('focus');
      input.value = '75';
      input.dispatch('input');
      applyBtn.dispatch('pointerdown');
      applyBtn.dispatch('click');
      expect(doc.el('draft-status').textContent).toContain('unsent 75 %');
      expect(doc.el('action-message').textContent).toBe('');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
    } finally {
      otherManual.close();
      dispose();
    }
  });

  it('bindMomentary activates on Space at btn-momentary and ignores Space on window or other buttons', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 1200 });

      doc.defaultView.dispatch('keydown', { key: ' ', code: 'Space', target: doc.el('btn-pause') });
      doc.el('btn-pause').dispatch('keydown', { key: ' ', code: 'Space' });
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      expect(doc.el('momentary-status').textContent).toBe('released');

      const momBtn = doc.el('btn-momentary');
      momBtn.dispatch('keydown', { key: ' ', code: 'Space' });
      const onReq = rig.http.expectOne('api/write');
      expect(onReq.request.body).toMatchObject({ writes: { Engine: { 'engine.throttle': 80 } } });
      onReq.flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();
      expect(doc.el('momentary-status').textContent).toBe('pressed (80 %)');

      momBtn.dispatch('keyup', { key: ' ', code: 'Space' });
      const offReq = rig.http.expectOne('api/write');
      expect(offReq.request.body).toMatchObject({ writes: { Engine: { 'engine.throttle': 20 } } });
      offReq.flush({ run_id: '1', operation: 2, all_queued: true });
      await rig.turn();
      expect(doc.el('momentary-status').textContent).toBe('released');
    } finally {
      dispose();
    }
  });

  it('keeps allowed Stop enabled during in-flight Step, surfaces queuedFailure.timeOutcome, resets explicit status on run end, and clears status problem on recovery', async () => {
    const pausedAt200 = {
      ...pausedState(2, 200),
      paused_at_ns: 200_000_000,
      time_epoch: 2,
      holding: false,
    };
    const rig = await startRig(pausedAt200);
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, mountDeps());
    try {
      await sendValues(rig, {
        simMs: 200,
        paused: true,
        holding: false,
        throttle: 20,
        speed: 1000,
        timeEpoch: 2,
      });

      const stepBtn = doc.el('btn-step-10');
      stepBtn.dispatch('pointerdown');
      stepBtn.dispatch('click');
      const timeReq = rig.http.expectOne('api/time');
      expect(stepBtn.disabled).toBe(true);
      expect(doc.el('btn-stop').disabled).toBe(false);
      timeReq.flush(decision('step', 1, 3, 210));
      await rig.deliver(
        h.event(commandEvent(50, 'step', 1, { at_ms: 210, time_epoch: 3 })),
        h.event({
          ...pausedState(3, 210),
          paused_at_ns: 210_000_000,
          time_epoch: 3,
          holding: false,
        }),
      );
      await rig.turn();

      const enqBtn = doc.el('btn-enqueue-50');
      enqBtn.dispatch('pointerdown');
      enqBtn.dispatch('click');
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 9, all_queued: true });
      await rig.turn();
      expect(doc.el('explicit-status').textContent).toContain('queued #9');

      doc.el('preset-75').dispatch('pointerdown');
      doc.el('preset-75').dispatch('click');
      stepBtn.dispatch('pointerdown');
      stepBtn.dispatch('click');
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 10, all_queued: true });
      await rig.turn();
      rig.http
        .expectOne('api/time')
        .flush(
          { error: { code: 'epoch-mismatch', message: 'another step won' } },
          { status: 409, statusText: 'Conflict' },
        );
      await rig.turn();
      expect(doc.el('time-failure-status').textContent).toContain('refused/epoch-mismatch');
      expect(doc.el('time-failure-status').textContent).toContain('this time command was refused');

      await rig.deliver(
        h.event({
          event: 'result',
          seq: 60,
          t_ms: 220,
          result: {
            vehicle_sil_run: 3,
            result: 'passed',
            end: 'completed',
            ok: true,
          },
        }),
        {
          type: 'session',
          session: summary({
            state: 'ended',
            phase: 'ended',
            launcher: {
              pid: 1,
              running: false,
              mode: 'cold',
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            variables: ENGINE_VARIABLES,
          }),
        },
      );
      expect(rig.front.status.get().run).toBe('ended');
      expect(doc.el('rpm-state').textContent).toContain('ended ·');
      expect(doc.el('rpm-value').textContent).toBe('—');
      expect(doc.el('explicit-status').textContent).toBe('idle');

      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const p = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: http.transport,
        socket: fake.factory,
        answerTimeoutMs: 1000,
      });
      http.expectOne('api/app').flush(h.app());
      const recoverFront = await p;
      const firstSocket = fake.last();
      firstSocket.open();
      firstSocket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({ launcher_state: stateEvent(1), variables: ENGINE_VARIABLES }),
          allowed: serverAllowed(1, alreadyRunning),
          runtime: defaultRuntime,
        }),
      );
      firstSocket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 10 });
      await vi.advanceTimersByTimeAsync(100);

      const recoverDoc = new FakeDocument();
      const disposeRecover = screenMod.mountCustomScreen(recoverFront, recoverDoc, mountDeps(true));
      try {
        firstSocket.close();
        await vi.advanceTimersByTimeAsync(100);
        expect(recoverDoc.el('action-message').textContent).not.toBe('');

        await vi.advanceTimersByTimeAsync(1000);
        const reconnected = fake.last();
        reconnected.open();
        reconnected.send(
          helloMsg({
            stream_seq: 1,
            session: summary({ launcher_state: stateEvent(2), variables: ENGINE_VARIABLES }),
            allowed: serverAllowed(2, alreadyRunning),
            runtime: defaultRuntime,
          }),
        );
        reconnected.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 11 });
        await vi.advanceTimersByTimeAsync(100);
        expect(recoverDoc.el('action-message').textContent).toBe('');
      } finally {
        disposeRecover();
      }
    } finally {
      dispose();
    }
  });

  it('summarizeStepFailure reads promoted failure and can_evidence without parsing step.message', () => {
    expect(
      screenMod.summarizeStepFailure({
        index: 1,
        line: 5,
        kind: 'expect',
        text: 'expect Engine.speed ge 1500',
        status: 'failed',
        start_ms: 0,
        at_ms: 100,
        end_ms: 100,
        code: 'scenario-failed',
        message: 'actual 1200 (expected >= 1500)',
      }),
    ).toEqual({ conditions: null, writes: null, canEvidence: null });

    expect(
      screenMod.summarizeStepFailure({
        index: 2,
        line: 10,
        kind: 'expect_can',
        text: 'expect_can CAN1 0x123',
        status: 'failed',
        start_ms: 0,
        at_ms: 200,
        end_ms: 200,
        code: 'scenario-failed',
        message: 'no match',
        failure: {
          at_ms: 200,
          code: 'scenario-failed',
          conditions: [
            {
              variable: 'Dashboard.speed',
              expected: [{ op: 'ge', value: 1500, tolerance: null }],
              actual: 0,
              sample_ms: 200,
            },
          ],
          writes: [],
        },
        can_evidence: {
          network: 'CAN1',
          kind: 'raw',
          can_id: 0x123,
          extended: false,
          matched_count: 0,
          signals: [],
        },
      }),
    ).toEqual({
      conditions: [{ variable: 'Dashboard.speed', actual: 0, sampleMs: 200, expectedCount: 1 }],
      writes: [],
      canEvidence: { network: 'CAN1', kind: 'raw', matchedCount: 0, signals: [] },
    });
  });
});
