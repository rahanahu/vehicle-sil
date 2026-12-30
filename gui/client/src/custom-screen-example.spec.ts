import { createLazyCanFrame, CAN_FLAG_EXTENDED } from './can';
import { ActionError, watch } from './index';
import type { CanFrame, Reason, VariableView } from './index';
import { bindMomentary, createMomentary, createWaveforms } from './ui';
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

// Minimal fake DOM matching what examples/gui_custom/screen.js touches in Node tests.
type Listener = (event: Record<string, unknown>) => void;

class FakeElement {
  id: string;
  tagName: string;
  textContent = '';
  disabled = false;
  value = '';
  min = '0';
  max = '100';
  step = '1';
  width = 600;
  height = 140;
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
  readonly listeners = new Map<string, Set<Listener>>();
  readonly drawnRects: [number, number, number, number][] = [];
  ownerDocument: FakeDocument;

  constructor(id: string, tagName: string, doc: FakeDocument) {
    this.id = id;
    this.tagName = tagName;
    this.ownerDocument = doc;
  }

  get valueAsNumber(): number {
    return Number(this.value);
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

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const payload = {
      type,
      target: this,
      currentTarget: this,
      detail: 1,
      button: 0,
      pointerId: 1,
      repeat: false,
      preventDefault: () => undefined,
      ...event,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(payload);
    }
  }

  getContext(): { clearRect: () => void; fillStyle: string; fillRect: (...a: number[]) => void } {
    return {
      clearRect: () => {
        this.drawnRects.length = 0;
      },
      fillStyle: '',
      fillRect: (x: number, y: number, w: number, h: number) => {
        this.drawnRects.push([x, y, w, h]);
      },
    };
  }
}

class FakeDocument {
  readonly elements = new Map<string, FakeElement>();
  readonly visibilityState = 'visible';
  readonly windowListeners = new Map<string, Set<Listener>>();
  readonly defaultView = {
    addEventListener: (type: string, fn: Listener) => {
      let set = this.windowListeners.get(type);
      if (!set) {
        set = new Set();
        this.windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: Listener) => {
      this.windowListeners.get(type)?.delete(fn);
    },
    dispatch: (type: string, event: Record<string, unknown> = {}) => {
      const payload = {
        type,
        repeat: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault: () => undefined,
        ...event,
      };
      for (const fn of [...(this.windowListeners.get(type) ?? [])]) {
        fn(payload);
      }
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
      this.elements.set(id, el);
    }
  }

  getElementById(id: string): FakeElement | null {
    return this.elements.get(id) ?? null;
  }

  el(id: string): FakeElement {
    const found = this.elements.get(id);
    if (!found) throw new Error(`missing fake element ${id}`);
    return found;
  }

  addEventListener(): void {
    // No-op for bindMomentary visibility listener in Node.
  }

  removeEventListener(): void {
    // No-op for bindMomentary visibility listener in Node.
  }
}

const ENGINE_VARIABLES = makeVariablesSummary([
  {
    name: 'Engine',
    connected: true,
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
    speed: number;
    timeEpoch?: number;
  },
) {
  await rig.turn();
  const ids = watchIds(rig);
  if (ids.length === 0) throw new Error('expected at least one active watch id');
  return rig.deliver(
    ...ids.map((id) => ({
      ...makeValuesMsg(id, opts.simMs, opts.paused, {
        Engine: {
          sample_ms: opts.simMs,
          sample_ns: opts.simMs * 1_000_000,
          sample_seq: 1,
          values: {
            'engine.throttle': opts.throttle,
            'engine.speed': opts.speed,
          },
        },
      }),
      sim_ns: opts.simMs * 1_000_000,
      holding: opts.holding ?? false,
      ...(opts.timeEpoch !== undefined ? { time_epoch: opts.timeEpoch } : {}),
    })),
  );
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

  it('deriveReadingState keeps 0 and false as valid values and separates holding, resuming, inactive, and offline', () => {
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

    // 0 is a valid measured value and ignores display_value (75).
    const zeroLive = screenMod.deriveReadingState(baseStatus, baseClock, makeView({ value: 0 }));
    expect(zeroLive.live).toBe(true);
    expect(zeroLive.current).toBe(true);
    expect(zeroLive.measuredValue).toBe(0);

    // false is a valid measured value.
    const falseLive = screenMod.deriveReadingState(
      baseStatus,
      baseClock,
      makeView({ value: false }),
    );
    expect(falseLive.current).toBe(true);
    expect(falseLive.measuredValue).toBe(false);

    // Resuming: live condition carrying a paused sample must NOT render as live.
    const resuming = screenMod.deriveReadingState(
      baseStatus,
      baseClock,
      makeView({
        value: 1000,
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

    // 0 ms initial hold is distinct from normal pause.
    const holding = screenMod.deriveReadingState(
      { ...baseStatus, run: 'paused' },
      { ...baseClock, sim_ms: 0 },
      makeView({
        value: 0,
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

    // Inactive and offline are withheld from measured meterValue.
    const inactive = screenMod.deriveReadingState(
      baseStatus,
      baseClock,
      makeView({ value: 1200, availability: 'inactive' }),
    );
    expect(inactive.current).toBe(false);
    expect(inactive.measuredValue).toBeNull();

    const offline = screenMod.deriveReadingState(
      { ...baseStatus, link: 'offline' },
      baseClock,
      makeView({ value: 1200 }),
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
    // Raw JSON.stringify drops non-enumerable prototype getters (e.g. network, idHex, j1939).
    const rawJson = JSON.parse(JSON.stringify(lazy)) as Record<string, unknown>;
    expect(rawJson['network']).toBeUndefined();
    expect(rawJson['idHex']).toBeUndefined();

    // Explicit copy preserves all 13 public fields through JSON.stringify and structuredClone.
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

  it('15% -> 85% rapid operation coalesces so the final sent value is 85%', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 1200 });

      // Rapidly click 15% then 85% while the first write is still in flight.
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
      // Still 0 second POST while first is in flight; coalesced pending shows 85%.
      expect(doc.el('coalesced-status').textContent).toBe('85 %');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);

      // Complete first write; client automatically flushes the coalesced final value 85%.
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

  it('numeric form does not double-send on Enter + change and allows intentional same-value re-operation', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 40, speed: 1600 });

      const input = doc.el('throttle-input');
      const form = doc.el('throttle-form');
      input.dispatch('focus');
      input.value = '40';
      // Enter submits the form; trailing change on input must NOT trigger a second write.
      form.dispatch('submit');
      input.dispatch('change');
      const w1 = rig.http.expectOne('api/write');
      expect(w1.request.body).toMatchObject({ writes: { Engine: { 'engine.throttle': 40 } } });
      w1.flush({ run_id: '1', operation: 1, all_queued: true });
      await rig.turn();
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

  it('normal Pause 10% -> 75% sends 0 writes during edit, 1 write on same ManualInputs Step, and another screen Step does not send it', async () => {
    const pausedAt200 = {
      ...pausedState(2, 200),
      paused_at_ns: 200_000_000,
      time_epoch: 2,
      holding: false,
    };
    const rig = await startRig(pausedAt200);
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
    const otherManual = rig.front.createManualInputs();
    try {
      await sendValues(rig, {
        simMs: 200,
        paused: true,
        holding: false,
        throttle: 10,
        speed: 1000,
      });

      // Edit 10% -> 75% while normally paused: 0 write POSTs during edit.
      const p75 = doc.el('preset-75');
      p75.dispatch('pointerdown');
      p75.dispatch('click');
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      expect(doc.el('draft-status').textContent).toContain('unsent 75 %');

      // Another screen's Step sends 0 writes for screen A's draft and discards it once epoch advances.
      const otherStep = otherManual.step(10);
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      const otherTimeReq = rig.http.expectOne('api/time');
      otherTimeReq.flush(decision('step', 1, 3, 210));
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

      // Now edit 10% -> 75% again and step via THIS screen's Step 10 ms: 1 write POST, then 1 time POST.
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
      // Confirm only 1 write POST was sent for the entire paused edit + step.
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
    } finally {
      otherManual.close();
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
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
    try {
      await sendValues(rig, {
        simMs: 0,
        paused: true,
        holding: true,
        throttle: 20,
        speed: 0,
      });
      // Initial 0 ms hold shows holding, NOT normal paused live reading.
      expect(doc.el('rpm-state').textContent).toContain('holding');
      expect(doc.el('rpm-value').textContent).toBe('—');

      // Explicit enqueue while paused confirms receipt without claiming application.
      const enqBtn = doc.el('btn-enqueue-50');
      enqBtn.dispatch('pointerdown');
      enqBtn.dispatch('click');
      const enqReq = rig.http.expectOne('api/write');
      enqReq.flush({ run_id: '1', operation: 9, all_queued: true });
      await rig.turn();
      expect(doc.el('explicit-status').textContent).toContain('queued #9');
      expect(doc.el('explicit-status').textContent).not.toContain('applied #9');

      // Switch to running, enqueue 50%, then drop WS before applied -> unknown wait, receipt preserved, 0 retry.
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

      // Drop WebSocket while awaiting applied(): must report unknown/interrupted without claiming applied or retrying.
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

  it('closes front only for owners, disables offline buttons while keeping allowed Stop operable, and unsubscribes cleanly', async () => {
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

    // Deliver online running state with a known target.
    socket.send(
      helloMsg({
        stream_seq: 1,
        session: summary({ launcher_state: stateEvent(1) }),
        allowed: serverAllowed(1, alreadyRunning, ok, refusal('not-stopping', 'stop first')),
        runtime: defaultRuntime,
      }),
    );
    socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 10 });
    await vi.advanceTimersByTimeAsync(100);

    const doc = new FakeDocument();
    const disposeBorrowed = screenMod.mountCustomScreen(front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
      ownsFront: false,
    });

    // Simulate WS disconnect while run target is known: ordinary controls disable, Stop stays allowed.
    socket.close();
    await vi.advanceTimersByTimeAsync(100);
    expect(doc.el('link-state').textContent).toBe('offline');
    expect(doc.el('btn-start').disabled).toBe(true);
    expect(doc.el('btn-pause').disabled).toBe(true);
    expect(doc.el('btn-step-10').disabled).toBe(true);
    expect(doc.el('btn-resume').disabled).toBe(true);
    expect(doc.el('btn-enqueue-50').disabled).toBe(true);
    expect(doc.el('btn-stop').disabled).toBe(false);

    // Clicking Stop while offline uses isSameRun(pin) and sends POST api/stop-session.
    const stopBtn = doc.el('btn-stop');
    stopBtn.dispatch('pointerdown');
    stopBtn.dispatch('click');
    const stopReq = http.expectOne('api/stop-session');
    expect(stopReq.request.body).toMatchObject({ instance: 'x', run_id: '1', force: false });
    stopReq.flush({ instance: 'x', run_id: '1' });
    await vi.advanceTimersByTimeAsync(0);

    // Borrowed screen teardown MUST NOT close the shared front and must detach listeners.
    disposeBorrowed();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(doc.el('btn-stop').listeners.get('click')?.size ?? 0).toBe(0);
    expect(doc.el('throttle-form').listeners.get('submit')?.size ?? 0).toBe(0);

    // Owner screen teardown MUST close front.
    const doc2 = new FakeDocument();
    const disposeOwned = screenMod.mountCustomScreen(front, doc2, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
      ownsFront: true,
    });
    disposeOwned();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(launcherAllowed().stop.ok).toBe(true);
  });

  it('bindRange slider 15% -> 85% rapid input coalesces to final value 85%', async () => {
    const rig = await startRig(stateEvent(1));
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 1200 });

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
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
    try {
      await sendValues(rig, {
        simMs: 200,
        paused: true,
        holding: false,
        throttle: 10,
        speed: 1000,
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
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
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

      // Subsequent values frames trigger render() but must NOT overwrite the failure with pressed.
      await sendValues(rig, { simMs: 150, paused: false, throttle: 20, speed: 1200 });
      await sendValues(rig, { simMs: 200, paused: false, throttle: 20, speed: 1200 });
      expect(doc.el('momentary-status').textContent).toContain('momentary error');
      expect(doc.el('momentary-status').textContent).toContain('peer-busy');
      expect(doc.el('momentary-status').textContent).not.toContain('pressed (80 %)');
    } finally {
      dispose();
    }
  });

  it('numeric form preserves edit-start pause pin across epoch change and clears stale pin on blur', async () => {
    const pausedAt200 = {
      ...pausedState(2, 200),
      paused_at_ns: 200_000_000,
      time_epoch: 2,
      holding: false,
    };
    const rig = await startRig(pausedAt200);
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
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

      // Begin editing at pause epoch 2, then advance to epoch 3 from another screen before 2nd digit.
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

      // Second digit + submit must NOT overwrite the epoch-2 pin and must be refused.
      input.dispatch('keydown', { key: '5' });
      input.value = '75';
      input.dispatch('input');
      form.dispatch('submit');
      expect(doc.el('action-message').textContent).toContain('refused');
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
      applyBtn.dispatch('pointerdown');
      form.dispatch('submit');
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
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
    try {
      await sendValues(rig, { simMs: 100, paused: false, throttle: 20, speed: 1200 });

      // Space on window or another button must NOT trigger momentary.
      doc.defaultView.dispatch('keydown', { key: ' ', code: 'Space', target: doc.el('btn-pause') });
      doc.el('btn-pause').dispatch('keydown', { key: ' ', code: 'Space' });
      expect(rig.http.requests.filter((r) => r.request.path.endsWith('api/write'))).toHaveLength(0);
      expect(doc.el('momentary-status').textContent).toBe('released');

      // Space on btn-momentary triggers ON (80%) and keyup releases to OFF (20%).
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

  it('keeps allowed Stop enabled during in-flight Step, resets explicit status on run end, and clears status problem on recovery', async () => {
    const pausedAt200 = {
      ...pausedState(2, 200),
      paused_at_ns: 200_000_000,
      time_epoch: 2,
      holding: false,
    };
    const rig = await startRig(pausedAt200);
    const doc = new FakeDocument();
    const dispose = screenMod.mountCustomScreen(rig.front, doc, {
      watch,
      ActionError,
      createWaveforms,
      createMomentary,
      bindMomentary,
    });
    try {
      await sendValues(rig, {
        simMs: 200,
        paused: true,
        holding: false,
        throttle: 20,
        speed: 1000,
        timeEpoch: 2,
      });

      // Allowed Stop stays enabled while Step is in flight.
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

      // Explicit status resets to idle when the run ends.
      const enqBtn = doc.el('btn-enqueue-50');
      enqBtn.dispatch('pointerdown');
      enqBtn.dispatch('click');
      rig.http.expectOne('api/write').flush({ run_id: '1', operation: 9, all_queued: true });
      await rig.turn();
      expect(doc.el('explicit-status').textContent).toContain('queued #9');

      // Time-command failure after confirmed write receipt renders timeOutcome accurately.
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
      expect(doc.el('explicit-status').textContent).toBe('idle');

      // Status problem clears automatically from action-message once the link recovers.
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
      const disposeRecover = screenMod.mountCustomScreen(recoverFront, recoverDoc, {
        watch,
        ActionError,
        createWaveforms,
        createMomentary,
        bindMomentary,
        ownsFront: true,
      });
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
});
