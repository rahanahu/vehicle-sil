// Real-Chromium browser regression suite for `PeerControlView.bindButton()` and
// `BusGatesController.bindButton()` (`@vehicle-sil/gui-client/ui`).
import { userEvent } from 'vitest/browser';
import { createFrontWithTransport } from './front';
import { ActionError, type Front } from './index';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets, type FakeSocket } from './testing/fake-web-socket';
import {
  alreadyRunning,
  helloMsg,
  serverAllowed,
  stateEvent,
  summary,
} from './testing/front-harness';
import {
  bindActionButton,
  createBusGates,
  createPeerControlView,
  createPeerOpTracker,
  type PeerActionOutcome,
  type PeerControlView,
} from './ui';

interface BrowserRig {
  readonly front: Front;
  readonly http: FakeHttp;
  readonly sockets: FakeWebSockets;
  readonly sinkErrors: unknown[];
  socket: FakeSocket;
  streamSeq: number;
  eventSeq: number;
  runId: string;
  deliver: (...msgs: Record<string, unknown>[]) => Promise<void>;
  buildSession: (opts?: {
    runId?: string;
    peers?: PeerVarInput[];
    participants?: { name: string; state: string; manual: boolean }[];
  }) => Record<string, unknown>;
}

interface PeerVarInput {
  readonly name: string;
  readonly connected: boolean;
  readonly incarnation?: string;
  readonly connection_id?: number;
  readonly withBusGate?: boolean;
}

const openFronts: Front[] = [];

async function flushTicks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function defaultCheckParticipants() {
  return [
    {
      name: 'SimulationController',
      role: 'controller',
      enabled: true,
      status: 'ok',
      manual: false,
      describe: false,
      command: [],
    },
    {
      name: 'Engine',
      role: 'ecu',
      enabled: true,
      status: 'ok',
      manual: false,
      describe: true,
      command: ['engine'],
    },
    {
      name: 'Dashboard',
      role: 'ecu',
      enabled: true,
      status: 'ok',
      manual: false,
      describe: true,
      command: ['dashboard'],
    },
  ];
}

function busGateDefs() {
  const names = ['ecu.connected', 'ecu.bus.CAN1.connected', 'ecu.bus.CAN1.tx', 'ecu.bus.CAN1.rx'];
  return names.map((name) => ({
    name,
    type: 'bool',
    role: 'input',
    writable: true,
    builtin: true,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    availability: 'active',
  }));
}

function makeVarsPayload(
  peers: PeerVarInput[],
  state: 'ready' | 'connecting' | 'failed' = 'ready',
) {
  return {
    state,
    reason: state === 'ready' ? null : `variables ${state}`,
    initial: { state: state === 'ready' ? 'ready' : 'pending' },
    peers_omitted: 0,
    variables_omitted: 0,
    operations: [],
    operations_from_seq: 0,
    peers: peers.map((p) => ({
      name: p.name,
      connected: p.connected,
      step0_eligible: true,
      ...(p.incarnation !== undefined ? { incarnation: p.incarnation } : {}),
      ...(p.connection_id !== undefined ? { connection_id: p.connection_id } : {}),
      variables: p.withBusGate ? busGateDefs() : [],
    })),
  };
}

function sendBusValues(
  rig: BrowserRig,
  peer: string,
  values: Record<string, boolean>,
): Promise<void> {
  const watches = rig.socket.sent.filter(
    (m): m is { type: 'watch'; id: number } =>
      typeof m === 'object' && m !== null && (m as { type?: string }).type === 'watch',
  );
  const watchId = watches[watches.length - 1]?.id ?? 1;
  return rig.deliver({
    type: 'values',
    run_id: rig.runId,
    watch_id: watchId,
    sim_ms: 100,
    paused: false,
    peers: { [peer]: { sample_ms: 100, values } },
  });
}

async function openRig(opts?: {
  peers?: PeerVarInput[];
  onError?: (err: unknown) => void;
}): Promise<BrowserRig> {
  const http = new FakeHttp();
  const sockets = new FakeWebSockets();
  const sinkErrors: unknown[] = [];
  const front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:18765/',
    token: 'tok',
    batchMs: 0,
    onError: (err) => {
      sinkErrors.push(err);
      opts?.onError?.(err);
    },
    http: http.transport,
    socket: sockets.factory,
  });
  openFronts.push(front);
  await flushTicks();
  http.expectOne('api/app').flush({
    vehicle_sil_gui: 7,
    version: '0.16.0',
    instance: 'inst-1',
    file: 'sim.yaml',
    limits: { step_ms_max: 10000, speed_min: 0.1, speed_max: 100, speed_default: 1 },
  });
  const socket = sockets.last();
  socket.open();

  const initialPeers: PeerVarInput[] = opts?.peers ?? [
    {
      name: 'Engine',
      connected: true,
      incarnation: 'eng-1',
      connection_id: 1,
      withBusGate: true,
    },
    { name: 'Dashboard', connected: false, withBusGate: false },
  ];

  const rig: BrowserRig = {
    front,
    http,
    sockets,
    sinkErrors,
    socket,
    streamSeq: 0,
    eventSeq: 10,
    runId: 'run-1',
    deliver: async (...msgs) => {
      const sequenced = new Set([
        'hello',
        'runtime',
        'allowed',
        'event',
        'synced',
        'session',
        'variables',
        'operation',
        'availability',
      ]);
      for (const msg of msgs) {
        const needsSeq =
          typeof msg['type'] === 'string' &&
          sequenced.has(msg['type']) &&
          msg['stream_seq'] === undefined;
        rig.socket.send(needsSeq ? { ...msg, stream_seq: ++rig.streamSeq } : msg);
      }
      await flushTicks();
    },
    buildSession: (sessionOpts) => {
      const runId = sessionOpts?.runId ?? rig.runId;
      const peers = sessionOpts?.peers ?? initialPeers;
      const participants = sessionOpts?.participants ?? [
        { name: 'Engine', state: 'joined', manual: false },
        { name: 'Dashboard', state: 'ended', manual: false },
      ];
      return summary(
        {
          launcher_state: stateEvent(1),
          allowed: serverAllowed(1, alreadyRunning),
          check: { ok: true, participants: defaultCheckParticipants() },
          participants,
          variables: makeVarsPayload(peers),
        },
        runId,
      );
    },
  };

  const sess = rig.buildSession();
  await rig.deliver(
    helloMsg({ instance: 'inst-1', session: sess, allowed: serverAllowed(1, alreadyRunning) }),
    { type: 'synced', run_id: rig.runId, last_seq: rig.eventSeq },
  );
  return rig;
}

function makeButton(label = 'Act'): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  document.body.append(btn);
  return btn;
}

function pointerClick(btn: HTMLElement, pointerType = 'mouse', pointerId = 1): void {
  btn.dispatchEvent(
    new PointerEvent('pointerdown', {
      button: 0,
      buttons: 1,
      pointerId,
      pointerType,
      bubbles: true,
      composed: true,
    }),
  );
  btn.dispatchEvent(
    new MouseEvent('click', {
      button: 0,
      detail: 1,
      bubbles: true,
      composed: true,
    }),
  );
}

/** Tracks net active `addEventListener` / `removeEventListener` balance across targets. */
function trackListeners(targets: EventTarget[]) {
  const originals = new Map<
    EventTarget,
    { add: EventTarget['addEventListener']; remove: EventTarget['removeEventListener'] }
  >();
  const activeByTarget = new Map<
    EventTarget,
    Map<string, Set<EventListenerOrEventListenerObject>>
  >();
  const captureFlag = (opts?: boolean | AddEventListenerOptions | EventListenerOptions): boolean =>
    typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
  for (const t of targets) {
    const add = t.addEventListener.bind(t);
    const remove = t.removeEventListener.bind(t);
    const buckets = new Map<string, Set<EventListenerOrEventListenerObject>>();
    originals.set(t, { add, remove });
    activeByTarget.set(t, buckets);
    t.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      opts?: boolean | AddEventListenerOptions,
    ) => {
      const res = add(type, listener, opts);
      if (listener) {
        const key = `${type}:${captureFlag(opts) ? '1' : '0'}`;
        let set = buckets.get(key);
        if (!set) {
          set = new Set();
          buckets.set(key, set);
        }
        set.add(listener);
      }
      return res;
    }) as EventTarget['addEventListener'];
    t.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      opts?: boolean | EventListenerOptions,
    ) => {
      if (listener) {
        const key = `${type}:${captureFlag(opts) ? '1' : '0'}`;
        buckets.get(key)?.delete(listener);
      }
      return remove(type, listener, opts);
    }) as EventTarget['removeEventListener'];
  }
  return {
    get net(): number {
      let total = 0;
      for (const buckets of activeByTarget.values()) {
        for (const set of buckets.values()) total += set.size;
      }
      return total;
    },
    restore(): void {
      for (const [t, orig] of originals) {
        t.addEventListener = orig.add;
        t.removeEventListener = orig.remove;
      }
    },
  };
}

describe('PeerControlView.bindButton and BusGatesController.bindButton (browser)', () => {
  const unhandledRejections: unknown[] = [];
  const uncaughtWindowErrors: unknown[] = [];
  const onUnhandled = (event: PromiseRejectionEvent) => {
    event.preventDefault();
    unhandledRejections.push(event.reason);
  };
  const onWindowError = (event: ErrorEvent) => {
    event.preventDefault();
    uncaughtWindowErrors.push(event.error ?? event.message);
  };

  beforeEach(() => {
    unhandledRejections.length = 0;
    uncaughtWindowErrors.length = 0;
    window.addEventListener('unhandledrejection', onUnhandled);
    window.addEventListener('error', onWindowError);
  });

  afterEach(() => {
    window.removeEventListener('unhandledrejection', onUnhandled);
    window.removeEventListener('error', onWindowError);
    for (const front of openFronts.splice(0, openFronts.length)) {
      front.close();
    }
    document.body.innerHTML = '';
  });

  it('auto-replaces existing bindings on double bindButton (peer->peer, bus->bus, peer->bus), keeps stale unbind idempotent, and leaks 0 DOM listeners', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    const btn = makeButton('Action');
    const spy = trackListeners([btn, document, window]);
    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      // 1. peer -> peer replacement on the same button without calling unbind1.
      const unbindPeer1 = view.bindButton(btn, { peer: 'Engine' });
      const listenersAfterFirst = spy.net;
      expect(listenersAfterFirst).toBeGreaterThan(0);

      const unbindPeer2 = view.bindButton(btn, { peer: 'Dashboard' });
      expect(spy.net).toBe(listenersAfterFirst);

      // Stale unbind1 is an idempotent no-op and must not detach peer2.
      unbindPeer1();
      unbindPeer1();
      expect(spy.net).toBe(listenersAfterFirst);

      pointerClick(btn);
      await flushTicks();
      // Only Dashboard Start is sent; Engine Stop is NOT sent.
      expect(rig.http.requests.map((p) => p.request.path)).toEqual(['api/runs/run-1/peers/start']);
      expect(rig.http.requests[0]!.request.body).toMatchObject({ peer: 'Dashboard' });
      rig.http.expectOne('api/runs/run-1/peers/start').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Dashboard',
        connection_id: 2,
        incarnation: 'dash-2',
      });
      await flushTicks();

      // 2. peer -> bus replacement on the same button without calling unbindPeer2.
      const unbindBus1 = gates.bindButton(btn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
      });
      expect(spy.net).toBe(listenersAfterFirst);
      unbindPeer2();
      expect(spy.net).toBe(listenersAfterFirst);

      // 3. bus -> bus replacement: tx-cut replaces rx-cut cleanly (latest mode wins).
      const unbindBus2 = gates.bindButton(btn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'tx-cut',
      });
      expect(spy.net).toBe(listenersAfterFirst);
      unbindBus1();
      expect(spy.net).toBe(listenersAfterFirst);

      pointerClick(btn);
      await flushTicks();
      const writeReq = rig.http.expectOne('api/write');
      expect(writeReq.request.body).toMatchObject({
        writes: {
          Engine: {
            'ecu.bus.CAN1.connected': true,
            'ecu.bus.CAN1.tx': false,
            'ecu.bus.CAN1.rx': true,
          },
        },
      });
      writeReq.flush({ run_id: 'run-1', seq: 1 });
      await flushTicks();

      // Unbinding the latest binding leaves 0 leaked DOM listeners and 0 ghost HTTP on click.
      unbindBus2();
      expect(spy.net).toBe(0);

      // 4. bus -> peer replacement on the same button without calling unbindBus3.
      const unbindBus3 = gates.bindButton(btn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
      });
      const unbindPeer3 = view.bindButton(btn, { peer: 'Dashboard' });
      expect(spy.net).toBe(listenersAfterFirst);
      unbindBus3();
      expect(spy.net).toBe(listenersAfterFirst);

      pointerClick(btn);
      await flushTicks();
      expect(rig.http.requests.map((p) => p.request.path)).toEqual(['api/runs/run-1/peers/start']);
      rig.http.expectOne('api/runs/run-1/peers/start').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Dashboard',
        connection_id: 6,
        incarnation: 'dash-6',
      });
      await flushTicks();

      unbindPeer3();
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();
      expect(unhandledRejections).toEqual([]);
    } finally {
      spy.restore();
      gates.close();
      view.close();
    }
  });

  it('isolates onResult and onError synchronous throws with 0 double-fire and 0 unhandledrejection', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    try {
      // 1. HTTP 200 where onResult throws synchronously: called once (ok: true), onError not called, routed to sink.
      const btn1 = makeButton('Start');
      const outcomes1: PeerActionOutcome[] = [];
      const errors1: unknown[] = [];
      const unbind1 = view.bindButton(btn1, {
        peer: 'Dashboard',
        onResult: (outcome) => {
          outcomes1.push(outcome);
          throw new Error('onResult boom on 200');
        },
        onError: (err) => errors1.push(err),
      });
      pointerClick(btn1);
      await flushTicks();
      rig.http.expectOne('api/runs/run-1/peers/start').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Dashboard',
        connection_id: 3,
        incarnation: 'dash-3',
      });
      await flushTicks();
      expect(outcomes1).toHaveLength(1);
      expect(outcomes1[0]!.ok).toBe(true);
      expect(errors1).toEqual([]);
      expect(rig.sinkErrors.map((e) => (e as Error).message)).toEqual(['onResult boom on 200']);
      expect(unhandledRejections).toEqual([]);
      unbind1();

      // 2. HTTP 409 where both onResult and onError throw: both run once, both routed to sink, 0 unhandledrejection.
      rig.sinkErrors.length = 0;
      const btn2 = makeButton('Stop');
      const outcomes2: PeerActionOutcome[] = [];
      const errors2: unknown[] = [];
      const unbind2 = view.bindButton(btn2, {
        peer: 'Engine',
        onResult: (outcome) => {
          outcomes2.push(outcome);
          throw new Error('onResult boom on 409');
        },
        onError: (err) => {
          errors2.push(err);
          throw new Error('onError boom on 409');
        },
      });
      pointerClick(btn2);
      await flushTicks();
      rig.http.expectOne('api/runs/run-1/peers/stop').flush(
        {
          error: { code: 'connection-mismatch', message: 'mismatch', detail: { mutated: false } },
        },
        { status: 409, statusText: 'Conflict' },
      );
      await flushTicks();
      expect(outcomes2).toHaveLength(1);
      expect(outcomes2[0]!.ok).toBe(false);
      expect(errors2).toHaveLength(1);
      expect(rig.sinkErrors.map((e) => (e as Error).message)).toEqual([
        'onResult boom on 409',
        'onError boom on 409',
      ]);
      expect(unhandledRejections).toEqual([]);
      unbind2();

      // 3. BusGates custom onCommit rejecting with throwing onError: isolated to sink, 0 unhandledrejection.
      rig.sinkErrors.length = 0;
      const btn3 = makeButton('Bus');
      const unbind3 = gates.bindButton(btn3, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        onCommit: async () => {
          throw new Error('bus commit boom');
        },
        onError: () => {
          throw new Error('bus onError boom');
        },
      });
      pointerClick(btn3);
      await flushTicks();
      expect(rig.sinkErrors.map((e) => (e as Error).message)).toEqual(['bus onError boom']);
      expect(unhandledRejections).toEqual([]);
      unbind3();

      // 4. Unhandled non-ActionError when neither onResult nor onError is supplied routes to sink (both peer & bus).
      rig.sinkErrors.length = 0;
      const btn4 = makeButton('Bus2');
      const unbind4 = gates.bindButton(btn4, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        onCommit: () => {
          throw new TypeError('unexpected bus bug');
        },
      });
      pointerClick(btn4);
      await flushTicks();
      expect(rig.sinkErrors.map((e) => (e as Error).message)).toEqual(['unexpected bus bug']);
      expect(unhandledRejections).toEqual([]);
      unbind4();

      rig.sinkErrors.length = 0;
      const rejectingTracker = {
        ...createPeerOpTracker(rig.front),
        start: () => Promise.reject(new TypeError('unexpected peer bug')),
      };
      const rejectingView = createPeerControlView(rig.front, { tracker: rejectingTracker });
      const btn5 = makeButton('PeerBug');
      const unbind5 = rejectingView.bindButton(btn5, { peer: 'Dashboard' });
      pointerClick(btn5);
      await flushTicks();
      expect(rig.sinkErrors.map((e) => (e as Error).message)).toEqual(['unexpected peer bug']);
      expect(unhandledRejections).toEqual([]);
      unbind5();
      rejectingView.close();
      rejectingTracker.close();
    } finally {
      gates.close();
      view.close();
    }
  });

  it('returns safe no-op unbind without throwing when front is closed, controller is closed, or signal is pre-aborted', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    const btn = makeButton('Closed');
    const spy = trackListeners([btn, document, window]);
    try {
      // Pre-aborted signal returns safe no-op and registers 0 listeners.
      const aborted = new AbortController();
      aborted.abort();
      const uAbortedPeer = view.bindButton(btn, { peer: 'Dashboard', signal: aborted.signal });
      const uAbortedBus = gates.bindButton(btn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        signal: aborted.signal,
      });
      expect(spy.net).toBe(0);
      uAbortedPeer();
      uAbortedBus();

      // Closed front with open view/controller must NOT throw ActionError('closed').
      rig.front.close();
      let uClosedFrontPeer!: () => void;
      let uClosedFrontBus!: () => void;
      expect(() => {
        uClosedFrontPeer = view.bindButton(btn, { peer: 'Dashboard' });
      }).not.toThrow();
      expect(() => {
        uClosedFrontBus = gates.bindButton(btn, {
          peer: 'Engine',
          network: 'CAN1',
          mode: 'rx-cut',
        });
      }).not.toThrow();
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();
      uClosedFrontPeer();
      uClosedFrontBus();

      // Closed view/controller returns no-op.
      view.close();
      gates.close();
      expect(() => view.bindButton(btn, { peer: 'Dashboard' })()).not.toThrow();
      expect(() =>
        gates.bindButton(btn, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' })(),
      ).not.toThrow();
      expect(spy.net).toBe(0);
    } finally {
      spy.restore();
      gates.close();
      view.close();
    }
  });

  it('re-validates state after startOptions() across sync unbind, abort, view.close, front.close, WS disconnect, isValid flip, re-entrant executeAction, null cancel, and sync throw', async () => {
    // Helper to run isolated sub-case on a fresh rig.
    const runCase = async (
      setup: (ctx: {
        rig: BrowserRig;
        view: PeerControlView;
        btn: HTMLButtonElement;
        ac: AbortController;
        getUnbind: () => () => void;
        setAllow: (v: boolean) => void;
      }) => () => Record<string, unknown> | null | undefined,
      opts?: { onError?: (err: unknown) => void },
    ) => {
      const rig = await openRig();
      const view = createPeerControlView(rig.front);
      const btn = makeButton('Start');
      const ac = new AbortController();
      let allow = true;
      let unbind: () => void = () => undefined;
      const startOptions = setup({
        rig,
        view,
        btn,
        ac,
        getUnbind: () => unbind,
        setAllow: (v) => {
          allow = v;
        },
      });
      unbind = view.bindButton(btn, {
        peer: 'Dashboard',
        signal: ac.signal,
        isValid: () => allow,
        startOptions,
        onError: opts?.onError,
      });
      pointerClick(btn);
      await flushTicks();
      return { rig, view, unbind };
    };

    // 1. startOptions returns null -> 0 HTTP.
    {
      const { rig, view, unbind } = await runCase(() => () => null);
      rig.http.verify();
      unbind();
      view.close();
    }

    // 2. startOptions calls synchronous unbind() -> 0 HTTP.
    {
      const { rig, view } = await runCase(({ getUnbind }) => () => {
        getUnbind()();
        return { keepInputs: 'all' };
      });
      rig.http.verify();
      view.close();
    }

    // 3. startOptions calls synchronous AbortController.abort() -> 0 HTTP.
    {
      const { rig, view } = await runCase(({ ac }) => () => {
        ac.abort();
        return { keepInputs: 'all' };
      });
      rig.http.verify();
      view.close();
    }

    // 4. startOptions calls synchronous view.close() -> 0 HTTP.
    {
      const { rig, view } = await runCase(({ view: v }) => () => {
        v.close();
        return { keepInputs: 'all' };
      });
      rig.http.verify();
      view.close();
    }

    // 5. startOptions calls synchronous front.close() -> 0 HTTP.
    {
      const { rig, view } = await runCase(({ rig: r }) => () => {
        r.front.close();
        return { keepInputs: 'all' };
      });
      rig.http.verify();
      view.close();
    }

    // 6. startOptions triggers synchronous WS disconnect -> 0 HTTP.
    {
      const { rig, view } = await runCase(({ rig: r }) => () => {
        r.socket.close();
        return { keepInputs: 'all' };
      });
      rig.http.verify();
      view.close();
    }

    // 7. startOptions flips user isValid to false -> 0 HTTP.
    {
      const { rig, view, unbind } = await runCase(({ setAllow }) => () => {
        setAllow(false);
        return { keepInputs: 'all' };
      });
      rig.http.verify();
      unbind();
      view.close();
    }

    // 8. startOptions re-entrantly invokes view.executeAction() -> strictly 1 HTTP total.
    {
      const { rig, view, unbind } = await runCase(({ view: v }) => () => {
        const pin = v.captureAction('Dashboard');
        void v.executeAction(pin);
        return { keepInputs: 'all' };
      });
      expect(rig.http.requests).toHaveLength(1);
      rig.http.expectOne('api/runs/run-1/peers/start').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Dashboard',
        connection_id: 4,
        incarnation: 'dash-4',
      });
      await flushTicks();
      rig.http.verify();
      unbind();
      view.close();
    }

    // 9. startOptions throws synchronously -> 0 HTTP, onError called once, 0 unhandledrejection.
    {
      const caught: unknown[] = [];
      const { rig, view, unbind } = await runCase(
        () => () => {
          throw new Error('bad startOptions');
        },
        { onError: (e) => caught.push(e) },
      );
      rig.http.verify();
      expect(caught).toHaveLength(1);
      expect((caught[0] as Error).message).toBe('bad startOptions');
      expect(unhandledRejections).toEqual([]);
      unbind();
      view.close();
    }

    // 10. startOptions sets button.disabled = true synchronously -> 0 HTTP.
    {
      const { rig, view, unbind } = await runCase(({ btn }) => () => {
        btn.disabled = true;
        return { keepInputs: 'all' };
      });
      rig.http.verify();
      unbind();
      view.close();
    }

    // 11. startOptions sets aria-disabled="true" synchronously -> 0 HTTP.
    {
      const { rig, view, unbind } = await runCase(({ btn }) => () => {
        btn.setAttribute('aria-disabled', 'true');
        return { keepInputs: 'all' };
      });
      rig.http.verify();
      unbind();
      view.close();
    }
  });

  it('rejects unknown option keys and invalid argument/callback types on both PeerControlView and BusGatesController without disturbing existing bindings', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    const btn = makeButton('Validate');
    try {
      // PeerControlView.bindButton validation
      expect(() =>
        view.bindButton(null as unknown as HTMLButtonElement, { peer: 'Engine' }),
      ).toThrow(ActionError);
      expect(() =>
        view.bindButton(btn, null as unknown as Parameters<PeerControlView['bindButton']>[1]),
      ).toThrow(ActionError);
      expect(() =>
        view.bindButton(btn, {
          peer: 'Engine',
          startOption: {},
        } as unknown as Parameters<PeerControlView['bindButton']>[1]),
      ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
      expect(() => view.bindButton(btn, { peer: '' })).toThrow(
        expect.objectContaining({ code: 'invalid-argument' }),
      );
      expect(() =>
        view.bindButton(btn, {
          peer: 'Engine',
          startOptions: 42 as unknown as Record<string, never>,
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid-argument' }));
      for (const field of ['isValid', 'onCommit', 'onResult', 'onError'] as const) {
        expect(() =>
          view.bindButton(btn, {
            peer: 'Engine',
            [field]: 'not-a-function',
          } as unknown as Parameters<PeerControlView['bindButton']>[1]),
        ).toThrow(expect.objectContaining({ code: 'invalid-argument' }));
      }
      expect(() =>
        view.bindButton(btn, {
          peer: 'Engine',
          signal: {} as unknown as AbortSignal,
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid-argument' }));
      expect(() =>
        view.bindButton(btn, {
          peer: 'Engine',
          root: {} as unknown as Node,
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid-argument' }));

      // BusGatesController.bindButton validation
      expect(() =>
        gates.bindButton(null as unknown as HTMLButtonElement, {
          peer: 'Engine',
          network: 'CAN1',
          mode: 'rx-cut',
        }),
      ).toThrow(ActionError);
      expect(() =>
        gates.bindButton(btn, {
          peer: 'Engine',
          network: 'CAN1',
          mode: 'rx-cut',
          typo: true,
        } as unknown as Parameters<typeof gates.bindButton>[1]),
      ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
      expect(() =>
        gates.bindButton(btn, {
          peer: 'Engine',
          network: 'CAN1',
          mode: 'bad-mode' as 'rx-cut',
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid-argument' }));
      for (const field of ['isValid', 'onCommit', 'onError'] as const) {
        expect(() =>
          gates.bindButton(btn, {
            peer: 'Engine',
            network: 'CAN1',
            mode: 'rx-cut',
            [field]: 123,
          } as unknown as Parameters<typeof gates.bindButton>[1]),
        ).toThrow(expect.objectContaining({ code: 'invalid-argument' }));
      }

      // Invalid call on an already-bound button must NOT detach the existing valid binding.
      const unbind = view.bindButton(btn, { peer: 'Dashboard' });
      expect(() =>
        view.bindButton(btn, {
          peer: 'Dashboard',
          unknownKey: 1,
        } as unknown as Parameters<PeerControlView['bindButton']>[1]),
      ).toThrow(ActionError);
      pointerClick(btn);
      await flushTicks();
      rig.http.expectOne('api/runs/run-1/peers/start').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Dashboard',
        connection_id: 5,
        incarnation: 'dash-5',
      });
      await flushTicks();
      unbind();
    } finally {
      gates.close();
      view.close();
    }
  });

  it('preserves full 409/504 refusal and unknown classification with 0 auto-retries and intact stop generation pin', async () => {
    const cases: {
      readonly peer: 'Engine' | 'Dashboard';
      readonly endpoint: 'api/runs/run-1/peers/stop' | 'api/runs/run-1/peers/start';
      readonly status: number;
      readonly code: string;
      readonly detail?: Record<string, unknown>;
      readonly expectedOutcome: 'refused' | 'unknown';
    }[] = [
      {
        peer: 'Engine',
        endpoint: 'api/runs/run-1/peers/stop',
        status: 409,
        code: 'connection-mismatch',
        detail: { mutated: false },
        expectedOutcome: 'refused',
      },
      {
        peer: 'Dashboard',
        endpoint: 'api/runs/run-1/peers/start',
        status: 409,
        code: 'already-active',
        detail: { mutated: false },
        expectedOutcome: 'refused',
      },
      {
        peer: 'Engine',
        endpoint: 'api/runs/run-1/peers/stop',
        status: 409,
        code: 'target-not-running',
        detail: { mutated: false },
        expectedOutcome: 'refused',
      },
      {
        peer: 'Dashboard',
        endpoint: 'api/runs/run-1/peers/start',
        status: 409,
        code: 'peer-op-busy',
        detail: { mutated: false },
        expectedOutcome: 'refused',
      },
      {
        peer: 'Dashboard',
        endpoint: 'api/runs/run-1/peers/start',
        status: 409,
        code: 'scenario-running',
        detail: { mutated: false },
        expectedOutcome: 'refused',
      },
      {
        peer: 'Engine',
        endpoint: 'api/runs/run-1/peers/stop',
        status: 409,
        code: 'peer-stop-rejected',
        detail: { mutated: true },
        expectedOutcome: 'unknown',
      },
      {
        peer: 'Dashboard',
        endpoint: 'api/runs/run-1/peers/start',
        status: 504,
        code: 'peer-start-timeout',
        expectedOutcome: 'unknown',
      },
      {
        peer: 'Engine',
        endpoint: 'api/runs/run-1/peers/stop',
        status: 504,
        code: 'peer-stop-timeout',
        expectedOutcome: 'unknown',
      },
    ];

    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    try {
      for (const tc of cases) {
        const btn = makeButton(tc.code);
        const outcomes: PeerActionOutcome[] = [];
        const unbind = view.bindButton(btn, {
          peer: tc.peer,
          onResult: (o) => outcomes.push(o),
        });
        pointerClick(btn);
        await flushTicks();
        const req = rig.http.expectOne(tc.endpoint);
        if (tc.peer === 'Engine') {
          expect(req.request.body).toEqual({
            instance: 'inst-1',
            target: { peer: 'Engine', incarnation: 'eng-1', connection_id: 1 },
          });
        }
        req.flush(
          {
            error: {
              code: tc.code,
              message: `${tc.code} message`,
              ...(tc.detail !== undefined ? { detail: tc.detail } : {}),
            },
          },
          { status: tc.status, statusText: tc.status === 504 ? 'Gateway Timeout' : 'Conflict' },
        );
        await flushTicks();

        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]!.ok).toBe(false);
        if (!outcomes[0]!.ok) {
          expect(outcomes[0]!.error.code).toBe(tc.code);
          expect(outcomes[0]!.error.outcome).toBe(tc.expectedOutcome);
        }
        expect(view.state.get().peer(tc.peer).op.problem).toMatchObject({
          code: tc.code,
          outcome: tc.expectedOutcome,
        });
        // Zero auto-retries.
        rig.http.verify();
        view.clearProblem(tc.peer);
        unbind();
      }
      expect(unhandledRejections).toEqual([]);
    } finally {
      view.close();
    }
  });

  it('invalidates held presses on both PeerControlView.bindButton and BusGatesController.bindButton on same-WS 1-tick hello+synced (0-emit) resync', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      const peerBtn = makeButton('Stop Engine');
      const busBtn = makeButton('RX Cut');
      const unbindPeer = view.bindButton(peerBtn, { peer: 'Engine' });
      const unbindBus = gates.bindButton(busBtn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
      });

      const directPeerPin = view.captureAction('Engine');
      const directBusPin = gates.captureTarget('Engine');
      expect(view.isActionCurrent(directPeerPin)).toBe(true);
      expect(gates.isTargetCurrent(directBusPin)).toBe(true);

      let peerStateEmits = 0;
      const offPeer = view.state.subscribe(() => {
        peerStateEmits += 1;
      });

      // Begin holding both buttons before the resync.
      peerBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 1, bubbles: true }),
      );
      busBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 2, bubbles: true }),
      );

      // Deliver 1-tick hello + synced with identical state on the same WebSocket.
      const identicalSess = rig.buildSession();
      await rig.deliver(
        helloMsg({
          instance: 'inst-1',
          session: identicalSess,
          allowed: serverAllowed(1, alreadyRunning),
        }),
        { type: 'synced', run_id: rig.runId, last_seq: rig.eventSeq },
      );
      offPeer();

      expect(peerStateEmits).toBe(0);
      expect(view.isActionCurrent(directPeerPin)).toBe(false);
      expect(gates.isTargetCurrent(directBusPin)).toBe(false);

      // Releasing the stale presses sends 0 HTTP requests.
      peerBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      busBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      await flushTicks();
      rig.http.verify();

      // Fresh clicks after resync succeed cleanly.
      pointerClick(peerBtn);
      await flushTicks();
      rig.http.expectOne('api/runs/run-1/peers/stop').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Engine',
        connection_id: 1,
        incarnation: 'eng-1',
        forced: false,
      });
      await flushTicks();

      unbindPeer();
      unbindBus();
    } finally {
      gates.close();
      view.close();
    }
  });

  it('handles pointercancel, mouse+keyboard conflict, key repeats, dynamic disabled/aria-disabled/isValid, label retargeting, standalone click, touch/pen, and bus-gate edge cases', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      let allow = true;
      const btn = makeButton('Start Dashboard');
      btn.id = 'dash-start-btn';
      const unbind = view.bindButton(btn, {
        peer: 'Dashboard',
        isValid: () => allow,
      });

      const flushStart = async () => {
        await flushTicks();
        rig.http.expectOne('api/runs/run-1/peers/start').flush({
          instance: 'inst-1',
          run_id: 'run-1',
          peer: 'Dashboard',
          connection_id: 9,
          incarnation: 'dash-9',
        });
        await flushTicks();
      };

      // 1. pointerdown -> pointercancel -> click sends 0 HTTP.
      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 10, bubbles: true }),
      );
      window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 10, bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      await flushTicks();
      rig.http.verify();

      // 2. Mouse held while pressing Space or Enter -> single HTTP each (no double fire).
      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 11, bubbles: true }),
      );
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      await flushStart();
      rig.http.verify();

      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 111, bubbles: true }),
      );
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      await flushStart();
      rig.http.verify();

      // 3. Space repeat-only sends 0 HTTP; Enter repeat is prevented.
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      await flushTicks();
      rig.http.verify();

      const enterRepeat = new KeyboardEvent('keydown', {
        key: 'Enter',
        repeat: true,
        cancelable: true,
        bubbles: true,
      });
      btn.dispatchEvent(enterRepeat);
      expect(enterRepeat.defaultPrevented).toBe(true);
      btn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));

      // Normal Space down -> repeat -> up -> click sends 1 HTTP.
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      await flushStart();
      rig.http.verify();

      // 4. Dynamic disabled / aria-disabled / isValid false mid-press -> 0 HTTP.
      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 12, bubbles: true }),
      );
      btn.disabled = true;
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      btn.disabled = false;
      await flushTicks();
      rig.http.verify();

      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 13, bubbles: true }),
      );
      btn.setAttribute('aria-disabled', 'true');
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      btn.removeAttribute('aria-disabled');
      await flushTicks();
      rig.http.verify();

      btn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 14, bubbles: true }),
      );
      allow = false;
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      allow = true;
      await flushTicks();
      rig.http.verify();

      // 5. <label for="..."> normal click sends 1 HTTP; retargeted htmlFor mid-press sends 0 HTTP; standalone .click() sends 1 HTTP.
      const label = document.createElement('label');
      label.htmlFor = btn.id;
      label.textContent = 'Trigger';
      document.body.append(label);
      const otherBtn = makeButton('Other');
      otherBtn.id = 'other-btn';

      label.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 15, bubbles: true }),
      );
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      await flushStart();

      label.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 16, bubbles: true }),
      );
      label.htmlFor = otherBtn.id;
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      await flushTicks();
      rig.http.verify();

      btn.click();
      await flushStart();

      // 6. Touch & pen PointerEvents succeed; touch pointercancel cancels.
      pointerClick(btn, 'touch', 20);
      await flushStart();
      pointerClick(btn, 'pen', 21);
      await flushStart();

      btn.dispatchEvent(
        new PointerEvent('pointerdown', {
          button: 0,
          buttons: 1,
          pointerId: 22,
          pointerType: 'touch',
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointercancel', { pointerId: 22, pointerType: 'touch', bubbles: true }),
      );
      btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      await flushTicks();
      rig.http.verify();
      unbind();

      // 7. BusGates: same-mode suppression, ecu.connected=false allows underlying bus write, peer disconnect mid-press sends 0 HTTP.
      const connectedBtn = makeButton('Connected');
      const rxCutBtn = makeButton('RX Cut');
      const uBusConn = gates.bindButton(connectedBtn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'connected',
      });
      const uBusRx = gates.bindButton(rxCutBtn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
      });

      // Already connected -> 0 HTTP.
      pointerClick(connectedBtn);
      await flushTicks();
      rig.http.verify();

      // ecu.connected = false: underlying bus gate write still succeeds while preserving ECU override.
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': false,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });
      expect(gates.state.get().rows[0]!.state.overriddenByEcu).toBe(true);
      pointerClick(rxCutBtn);
      await flushTicks();
      rig.http.expectOne('api/write').flush({ run_id: 'run-1', seq: 2 });
      await flushTicks();
      expect(gates.state.get().rows[0]!.state.overriddenByEcu).toBe(true);

      // Peer disconnect mid-press invalidates held press -> 0 HTTP.
      const txCutBtn = makeButton('TX Cut');
      const uBusTx = gates.bindButton(txCutBtn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'tx-cut',
      });
      txCutBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 30, bubbles: true }),
      );
      await rig.deliver({
        type: 'variables',
        run_id: rig.runId,
        variables: makeVarsPayload([
          { name: 'Engine', connected: false, withBusGate: true },
          { name: 'Dashboard', connected: false, withBusGate: false },
        ]),
      });
      txCutBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      await flushTicks();
      rig.http.verify();

      uBusConn();
      uBusRx();
      uBusTx();
    } finally {
      gates.close();
      view.close();
    }
  });

  it('suppresses view1 callbacks when view1 closes mid-flight on a shared PeerOpTracker while keeping view2 live', async () => {
    const rig = await openRig();
    const sharedTracker = createPeerOpTracker(rig.front);
    const view1 = createPeerControlView(rig.front, { tracker: sharedTracker });
    const view2 = createPeerControlView(rig.front, { tracker: sharedTracker });
    const btn1 = makeButton('View1 Start');
    const btn2 = makeButton('View2 Start');
    const v1Results: PeerActionOutcome[] = [];
    const v1Errors: unknown[] = [];
    const v2Results: PeerActionOutcome[] = [];
    try {
      view1.bindButton(btn1, {
        peer: 'Dashboard',
        onResult: (o) => v1Results.push(o),
        onError: (e) => v1Errors.push(e),
      });
      view2.bindButton(btn2, {
        peer: 'Dashboard',
        onResult: (o) => v2Results.push(o),
      });

      pointerClick(btn1);
      await flushTicks();
      const req1 = rig.http.expectOne('api/runs/run-1/peers/start');
      view1.close();
      expect(sharedTracker.isBusy('Dashboard')).toBe(true);
      req1.flush(
        { error: { code: 'peer-start-timeout', message: 'timeout' } },
        { status: 504, statusText: 'Gateway Timeout' },
      );
      await flushTicks();

      expect(v1Results).toEqual([]);
      expect(v1Errors).toEqual([]);
      expect(view2.state.get().peer('Dashboard').op.problem).toMatchObject({
        code: 'peer-start-timeout',
        outcome: 'unknown',
      });

      pointerClick(btn2);
      await flushTicks();
      rig.http.expectOne('api/runs/run-1/peers/start').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Dashboard',
        connection_id: 14,
        incarnation: 'dash-14',
      });
      await flushTicks();
      expect(v2Results).toHaveLength(1);
      expect(v2Results[0]!.ok).toBe(true);
      expect(unhandledRejections).toEqual([]);
    } finally {
      view1.close();
      view2.close();
      sharedTracker.close();
    }
  });

  it('unbinds an existing binding when rebound with a pre-aborted signal, closed controller, or closed front while preserving existing bindings on invalid options', async () => {
    const rig = await openRig();
    const closedRig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    const closedView = createPeerControlView(rig.front);
    const closedGates = createBusGates(rig.front);
    closedView.close();
    closedGates.close();

    const viewOnClosedFront = createPeerControlView(closedRig.front);
    const gatesOnClosedFront = createBusGates(closedRig.front);
    closedRig.front.close();

    const btn = makeButton('Rebind');
    const spy = trackListeners([btn, document, window]);
    const aborted = new AbortController();
    aborted.abort();
    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      // 1. PeerControlView: active -> rebind with pre-aborted signal detaches stale binding.
      view.bindButton(btn, { peer: 'Dashboard' });
      expect(spy.net).toBeGreaterThan(0);
      view.bindButton(btn, { peer: 'Dashboard', signal: aborted.signal });
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();

      // 2. PeerControlView: active -> rebind with closed controller detaches stale binding.
      view.bindButton(btn, { peer: 'Dashboard' });
      expect(spy.net).toBeGreaterThan(0);
      closedView.bindButton(btn, { peer: 'Dashboard' });
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();

      // 3. PeerControlView: active -> rebind with closed front detaches stale binding.
      view.bindButton(btn, { peer: 'Dashboard' });
      expect(spy.net).toBeGreaterThan(0);
      viewOnClosedFront.bindButton(btn, { peer: 'Dashboard' });
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();

      // 4. BusGatesController: active -> rebind with pre-aborted signal detaches stale binding.
      gates.bindButton(btn, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' });
      expect(spy.net).toBeGreaterThan(0);
      gates.bindButton(btn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'tx-cut',
        signal: aborted.signal,
      });
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();

      // 5. BusGatesController: active -> rebind with closed controller detaches stale binding.
      gates.bindButton(btn, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' });
      expect(spy.net).toBeGreaterThan(0);
      closedGates.bindButton(btn, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' });
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();

      // 6. BusGatesController: active -> rebind with closed front detaches stale binding.
      gates.bindButton(btn, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' });
      expect(spy.net).toBeGreaterThan(0);
      gatesOnClosedFront.bindButton(btn, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' });
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();

      // 7. Cross-controller: active peer -> aborted bus, and active bus -> aborted peer.
      view.bindButton(btn, { peer: 'Dashboard' });
      expect(spy.net).toBeGreaterThan(0);
      gates.bindButton(btn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        signal: aborted.signal,
      });
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();

      gates.bindButton(btn, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' });
      expect(spy.net).toBeGreaterThan(0);
      view.bindButton(btn, { peer: 'Dashboard', signal: aborted.signal });
      expect(spy.net).toBe(0);
      pointerClick(btn);
      await flushTicks();
      rig.http.verify();

      // 8. Invalid options on rebind (even with pre-aborted signal) throw without detaching active binding.
      const unbindPeer = view.bindButton(btn, { peer: 'Dashboard' });
      const peerListeners = spy.net;
      expect(() =>
        view.bindButton(btn, {
          peer: 'Dashboard',
          signal: aborted.signal,
          unknownKey: true,
        } as unknown as Parameters<PeerControlView['bindButton']>[1]),
      ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
      expect(spy.net).toBe(peerListeners);
      pointerClick(btn);
      await flushTicks();
      rig.http.expectOne('api/runs/run-1/peers/start').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Dashboard',
        connection_id: 21,
        incarnation: 'dash-21',
      });
      await flushTicks();
      unbindPeer();
      expect(spy.net).toBe(0);

      const unbindBus = gates.bindButton(btn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
      });
      const busListeners = spy.net;
      expect(() =>
        gates.bindButton(btn, {
          peer: 'Engine',
          network: 'CAN1',
          mode: 'invalid' as 'rx-cut',
          signal: aborted.signal,
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }));
      expect(spy.net).toBe(busListeners);
      pointerClick(btn);
      await flushTicks();
      rig.http.expectOne('api/write').flush({ run_id: 'run-1', seq: 21 });
      await flushTicks();
      unbindBus();
      expect(spy.net).toBe(0);
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      spy.restore();
      viewOnClosedFront.close();
      gatesOnClosedFront.close();
      gates.close();
      view.close();
    }
  });

  it('isolates throwing isValid (fail closed on self, no sibling tracker poisoning, error reported with 0 uncaught window errors)', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      // 1. Throwing isValid during shared StatusPinTracker.notify():
      //    - btnA (registered first) throws during notify() and must fail closed on self
      //    - sibling btnB (PeerControlView) and btnC (BusGatesController) on the same Front must
      //      still receive notify() so their pins invalidate even if their predicates later recover.
      let throwOnA = false;
      let allowB = true;
      let allowC = true;
      let siblingBChecksDuringInvalid = 0;
      let siblingCChecksDuringInvalid = 0;
      const btnA = makeButton('Throw A');
      const btnB = makeButton('Sibling Peer B');
      const btnC = makeButton('Sibling Bus C');

      const unbindA = view.bindButton(btnA, {
        peer: 'Engine',
        isValid: () => {
          if (throwOnA) throw new Error('isValid notify boom');
          return true;
        },
      });
      const unbindB = view.bindButton(btnB, {
        peer: 'Dashboard',
        isValid: () => {
          if (!allowB) siblingBChecksDuringInvalid += 1;
          return allowB;
        },
      });
      const unbindC = gates.bindButton(btnC, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        isValid: () => {
          if (!allowC) siblingCChecksDuringInvalid += 1;
          return allowC;
        },
      });

      // Hold gestures on all three buttons simultaneously while valid (Space on A/B, pointer on C).
      btnA.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      btnB.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      btnC.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 43, bubbles: true }),
      );

      // Flip A to throw and siblings B/C to invalid, then trigger shared StatusPinTracker.notify()
      // via an unrelated peer change (keeping Engine and Dashboard pins otherwise current).
      throwOnA = true;
      allowB = false;
      allowC = false;
      await rig.deliver({
        type: 'variables',
        run_id: rig.runId,
        variables: makeVarsPayload([
          {
            name: 'Engine',
            connected: true,
            incarnation: 'eng-1',
            connection_id: 1,
            withBusGate: true,
          },
          { name: 'Dashboard', connected: false, withBusGate: false },
          { name: 'Auxiliary', connected: true, incarnation: 'aux-1', connection_id: 99 },
        ]),
      });

      expect(
        rig.sinkErrors.some((e) => e instanceof Error && e.message === 'isValid notify boom'),
      ).toBe(true);
      expect(siblingBChecksDuringInvalid).toBeGreaterThan(0);
      expect(siblingCChecksDuringInvalid).toBeGreaterThan(0);
      expect(uncaughtWindowErrors).toEqual([]);

      // Restore predicates before releasing: all three held gestures must stay invalidated (0 HTTP).
      throwOnA = false;
      allowB = true;
      allowC = true;
      btnA.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      btnA.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      btnB.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      btnB.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      btnC.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      await flushTicks();
      rig.http.verify();
      expect(uncaughtWindowErrors).toEqual([]);

      // 2. Throwing isValid at pointerdown capture and click time (both PeerControlView & BusGatesController).
      rig.sinkErrors.length = 0;
      throwOnA = true;
      pointerClick(btnA);
      await flushTicks();
      rig.http.verify();
      expect(rig.sinkErrors.map((e) => (e as Error).message)).toContain('isValid notify boom');
      expect(uncaughtWindowErrors).toEqual([]);

      rig.sinkErrors.length = 0;
      const btnBusThrow = makeButton('Bus Throw');
      const busErrors: unknown[] = [];
      const unbindBusThrow = gates.bindButton(btnBusThrow, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'tx-cut',
        isValid: () => {
          throw new Error('bus isValid boom');
        },
        onError: (err) => busErrors.push(err),
      });
      pointerClick(btnBusThrow);
      await flushTicks();
      rig.http.verify();
      expect(busErrors.map((e) => (e as Error).message)).toEqual(['bus isValid boom']);
      expect(uncaughtWindowErrors).toEqual([]);
      unbindBusThrow();

      // 3. Throwing isValid post-startOptions() in PeerControlView.bindButton fails closed and reports cleanly.
      rig.sinkErrors.length = 0;
      let throwAfterStart = false;
      const btnPostStart = makeButton('Post Start Throw');
      const unbindPostStart = view.bindButton(btnPostStart, {
        peer: 'Dashboard',
        isValid: () => {
          if (throwAfterStart) throw new Error('post-startOptions isValid boom');
          return true;
        },
        startOptions: () => {
          throwAfterStart = true;
          return { keepInputs: 'all' };
        },
      });
      pointerClick(btnPostStart);
      await flushTicks();
      rig.http.verify();
      expect(rig.sinkErrors.map((e) => (e as Error).message)).toEqual([
        'post-startOptions isValid boom',
      ]);
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);

      unbindPostStart();
      unbindA();
      unbindB();
      unbindC();
    } finally {
      gates.close();
      view.close();
    }
  });

  it('unwinds state subscription and shared pin tracker cleanly if bindPinnedButtonGesture or state.subscribe throws synchronously', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);

    const trackSubscriptions = <T>(target: {
      readonly subscribe: (listener: (value: T) => void, options?: never) => () => void;
    }) => {
      const mutable = target as {
        subscribe: (listener: (value: T) => void, options?: unknown) => () => void;
      };
      const orig = mutable.subscribe;
      let active = 0;
      let calls = 0;
      mutable.subscribe = (listener, options) => {
        calls += 1;
        active += 1;
        const off = orig.call(target, listener, options);
        let closed = false;
        return () => {
          if (!closed) {
            closed = true;
            active -= 1;
          }
          off();
        };
      };
      return {
        get active() {
          return active;
        },
        get calls() {
          return calls;
        },
        restore: () => {
          mutable.subscribe = orig;
        },
      };
    };

    const statusTracker = trackSubscriptions(rig.front.status);
    const viewStateTracker = trackSubscriptions(view.state);
    const gatesStateTracker = trackSubscriptions(gates.state);
    try {
      const duckBtn = {
        disabled: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as unknown as HTMLButtonElement;

      // 1. bindPinnedButtonGesture throws on duck-typed button (missing getRootNode):
      //    both view.state subscription and shared StatusPinTracker must unwind to 0 active.
      expect(() => view.bindButton(duckBtn, { peer: 'Dashboard' })).toThrow(TypeError);
      expect(viewStateTracker.calls).toBe(1);
      expect(viewStateTracker.active).toBe(0);
      expect(statusTracker.calls).toBe(1);
      expect(statusTracker.active).toBe(0);

      // Same for BusGatesController.bindButton.
      expect(() =>
        gates.bindButton(duckBtn, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' }),
      ).toThrow(TypeError);
      expect(gatesStateTracker.calls).toBe(1);
      expect(gatesStateTracker.active).toBe(0);
      expect(statusTracker.calls).toBe(2);
      expect(statusTracker.active).toBe(0);

      // 2. If state.subscribe throws synchronously, shared StatusPinTracker must still unwind cleanly.
      viewStateTracker.restore();
      const throwingSubscribe = vi.spyOn(view.state, 'subscribe').mockImplementationOnce(() => {
        throw new Error('subscribe boom');
      });
      const realBtn = makeButton('Real');
      expect(() => view.bindButton(realBtn, { peer: 'Dashboard' })).toThrow('subscribe boom');
      expect(statusTracker.calls).toBe(3);
      expect(statusTracker.active).toBe(0);
      throwingSubscribe.mockRestore();

      // 3. With a live sibling binding on the same Front, a throwing duck-typed bind leaves the
      //    sibling operational and refcount balanced when the sibling later unbinds.
      const unbindSibling = view.bindButton(realBtn, { peer: 'Dashboard' });
      expect(statusTracker.active).toBe(1);
      expect(() => view.bindButton(duckBtn, { peer: 'Engine' })).toThrow(TypeError);
      expect(statusTracker.active).toBe(1);

      pointerClick(realBtn);
      await flushTicks();
      rig.http.expectOne('api/runs/run-1/peers/start').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Dashboard',
        connection_id: 30,
        incarnation: 'dash-30',
      });
      await flushTicks();

      unbindSibling();
      expect(statusTracker.active).toBe(0);
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      gatesStateTracker.restore();
      viewStateTracker.restore();
      statusTracker.restore();
      gates.close();
      view.close();
    }
  });

  it('scales linearly O(N) per state change (32 and 128 buttons), shares 1 state.subscribe per controller, and isolates sibling controllers on one Front', async () => {
    const trackSubscriptions = <T>(target: {
      readonly subscribe: (listener: (value: T) => void, options?: never) => () => void;
    }) => {
      const mutable = target as {
        subscribe: (listener: (value: T) => void, options?: unknown) => () => void;
      };
      const orig = mutable.subscribe;
      let active = 0;
      let calls = 0;
      mutable.subscribe = (listener, options) => {
        calls += 1;
        active += 1;
        const off = orig.call(target, listener, options);
        let closed = false;
        return () => {
          if (!closed) {
            closed = true;
            active -= 1;
          }
          off();
        };
      };
      return {
        get active() {
          return active;
        },
        get calls() {
          return calls;
        },
        restore: () => {
          mutable.subscribe = orig;
        },
      };
    };

    const rig = await openRig();
    const opTracker = createPeerOpTracker(rig.front);
    const view = createPeerControlView(rig.front, { tracker: opTracker });
    const gates = createBusGates(rig.front);
    const statusSpy = trackSubscriptions(rig.front.status);
    const viewStateSpy = trackSubscriptions(view.state);
    const gatesStateSpy = trackSubscriptions(gates.state);

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      // 1. Single-controller O(N) scaling at N = 32 and N = 128 on BusGatesController.
      let txFlip = true;
      for (const n of [32, 128]) {
        const buttons: HTMLButtonElement[] = [];
        const unbinds: (() => void)[] = [];
        let checks = 0;
        const callsBefore = gatesStateSpy.calls;
        for (let i = 0; i < n; i++) {
          const btn = makeButton(`Bus ${i}`);
          buttons.push(btn);
          unbinds.push(
            gates.bindButton(btn, {
              peer: 'Engine',
              network: 'CAN1',
              mode: 'rx-cut',
              isValid: () => {
                checks += 1;
                return true;
              },
            }),
          );
        }
        expect(checks).toBe(0);
        expect(gatesStateSpy.calls - callsBefore).toBe(1);
        expect(gatesStateSpy.active).toBe(1);
        expect(statusSpy.active).toBe(1);

        // Hold Space on all N buttons -> 1 controller state change must run exactly N checks (not N^2).
        for (const btn of buttons) {
          btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        }
        expect(checks).toBe(n);
        checks = 0;
        txFlip = !txFlip;
        await sendBusValues(rig, 'Engine', {
          'ecu.connected': true,
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': txFlip,
          'ecu.bus.CAN1.rx': true,
        });
        expect(checks).toBe(n);

        // With 1 held button among N bound buttons -> 1 controller state change runs exactly 1 check.
        for (const btn of buttons) btn.dispatchEvent(new FocusEvent('blur'));
        buttons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        checks = 0;
        txFlip = !txFlip;
        await sendBusValues(rig, 'Engine', {
          'ecu.connected': true,
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': txFlip,
          'ecu.bus.CAN1.rx': true,
        });
        expect(checks).toBe(1);

        for (const unbind of unbinds) unbind();
        for (const btn of buttons) btn.remove();
        expect(gatesStateSpy.active).toBe(0);
        expect(statusSpy.active).toBe(0);
      }

      // 2. Single-controller O(N) scaling at N = 32 and N = 128 on PeerControlView.
      for (const n of [32, 128]) {
        const buttons: HTMLButtonElement[] = [];
        const unbinds: (() => void)[] = [];
        let checks = 0;
        const callsBefore = viewStateSpy.calls;
        for (let i = 0; i < n; i++) {
          const btn = makeButton(`Peer ${i}`);
          buttons.push(btn);
          unbinds.push(
            view.bindButton(btn, {
              peer: 'Engine',
              isValid: () => {
                checks += 1;
                return true;
              },
            }),
          );
        }
        expect(checks).toBe(0);
        expect(viewStateSpy.calls - callsBefore).toBe(1);
        expect(viewStateSpy.active).toBe(1);
        expect(statusSpy.active).toBe(1);

        for (const btn of buttons) {
          btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        }
        expect(checks).toBe(n);
        checks = 0;
        const dashPin = view.captureAction('Dashboard');
        expect(dashPin).not.toBeNull();
        const opPromise = view.executeAction(dashPin);
        expect(checks).toBe(n);

        // Settle the in-flight Dashboard start so opTracker returns to idle (another 1 state change).
        for (const btn of buttons) btn.dispatchEvent(new FocusEvent('blur'));
        buttons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        checks = 0;
        rig.http
          .expectOne('api/runs/run-1/peers/start')
          .flush(
            { error: { code: 'peer-op-busy', message: 'busy' } },
            { status: 409, statusText: 'Conflict' },
          );
        await expect(opPromise).rejects.toBeInstanceOf(ActionError);
        expect(checks).toBe(1);
        view.clearProblem('Dashboard');

        for (const unbind of unbinds) unbind();
        for (const btn of buttons) btn.remove();
        expect(viewStateSpy.active).toBe(0);
        expect(statusSpy.active).toBe(0);
      }

      // 3. Multi-controller isolation on a shared Front (32 BusGates + 32 PeerControlView buttons).
      const busBtns: HTMLButtonElement[] = [];
      const peerBtns: HTMLButtonElement[] = [];
      const busUnbinds: (() => void)[] = [];
      const peerUnbinds: (() => void)[] = [];
      let busChecks = 0;
      let peerChecks = 0;
      for (let i = 0; i < 32; i++) {
        const bBtn = makeButton(`SharedBus ${i}`);
        busBtns.push(bBtn);
        busUnbinds.push(
          gates.bindButton(bBtn, {
            peer: 'Engine',
            network: 'CAN1',
            mode: 'rx-cut',
            isValid: () => {
              busChecks += 1;
              return true;
            },
          }),
        );
        const pBtn = makeButton(`SharedPeer ${i}`);
        peerBtns.push(pBtn);
        peerUnbinds.push(
          view.bindButton(pBtn, {
            peer: 'Engine',
            isValid: () => {
              peerChecks += 1;
              return true;
            },
          }),
        );
      }
      expect(gatesStateSpy.active).toBe(1);
      expect(viewStateSpy.active).toBe(1);
      expect(statusSpy.active).toBe(1);

      for (const btn of busBtns) {
        btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      }
      for (const btn of peerBtns) {
        btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      }
      expect(busChecks).toBe(32);
      expect(peerChecks).toBe(32);

      // BusGatesController.state change -> checks ONLY BusGates buttons (32), 0 PeerControlView checks.
      busChecks = 0;
      peerChecks = 0;
      txFlip = !txFlip;
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': txFlip,
        'ecu.bus.CAN1.rx': true,
      });
      expect(busChecks).toBe(32);
      expect(peerChecks).toBe(0);

      // PeerControlView.state change -> checks ONLY PeerControlView buttons (32), 0 BusGates checks.
      busChecks = 0;
      peerChecks = 0;
      const dashPin2 = view.captureAction('Dashboard');
      const opPromise2 = view.executeAction(dashPin2);
      expect(busChecks).toBe(0);
      expect(peerChecks).toBe(32);
      rig.http
        .expectOne('api/runs/run-1/peers/start')
        .flush(
          { error: { code: 'peer-op-busy', message: 'busy' } },
          { status: 409, statusText: 'Conflict' },
        );
      await expect(opPromise2).rejects.toBeInstanceOf(ActionError);
      view.clearProblem('Dashboard');

      // Front-level status change -> checks each controller's buttons once (32 + 32 = 64).
      busChecks = 0;
      peerChecks = 0;
      await rig.deliver({
        type: 'event',
        run_id: rig.runId,
        seq: ++rig.eventSeq,
        event: { ...stateEvent(1), speed: 2 },
      });
      expect(busChecks).toBe(32);
      expect(peerChecks).toBe(32);

      // Unbinding all BusGates buttons releases gates.state while keeping PeerControlView & Front active.
      for (const unbind of busUnbinds) unbind();
      expect(gatesStateSpy.active).toBe(0);
      expect(viewStateSpy.active).toBe(1);
      expect(statusSpy.active).toBe(1);

      // PeerControlView remains operational after BusGates releases.
      for (const btn of peerBtns) btn.dispatchEvent(new FocusEvent('blur'));
      pointerClick(peerBtns[0]!);
      await flushTicks();
      rig.http.expectOne('api/runs/run-1/peers/stop').flush({
        instance: 'inst-1',
        run_id: 'run-1',
        peer: 'Engine',
        stopped: true,
      });
      await flushTicks();

      for (const unbind of peerUnbinds) unbind();
      expect(viewStateSpy.active).toBe(0);
      expect(statusSpy.active).toBe(0);
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      gatesStateSpy.restore();
      viewStateSpy.restore();
      statusSpy.restore();
      gates.close();
      view.close();
      opTracker.close();
    }
  });

  it('never resurrects held pointer or keyboard gestures across transient valid->invalid->valid (ABA), mid-press ECU/Run swaps, WS disconnect, or double-submit', async () => {
    const rig = await openRig();
    const opTracker = createPeerOpTracker(rig.front);
    const view = createPeerControlView(rig.front, { tracker: opTracker });
    const gates = createBusGates(rig.front);

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      let allowBus = true;
      let allowPeer = true;
      let busCommits = 0;
      let peerCommits = 0;
      const busBtn = makeButton('Bus ABA');
      const peerBtn = makeButton('Peer ABA');
      const unbindBus = gates.bindButton(busBtn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        isValid: () => allowBus,
        onCommit: () => {
          busCommits += 1;
        },
      });
      const unbindPeer = view.bindButton(peerBtn, {
        peer: 'Engine',
        isValid: () => allowPeer,
        onCommit: () => {
          peerCommits += 1;
        },
      });

      let tx = true;
      const pulseBusState = async () => {
        tx = !tx;
        await sendBusValues(rig, 'Engine', {
          'ecu.connected': true,
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': tx,
          'ecu.bus.CAN1.rx': true,
        });
      };
      const pulsePeerState = async () => {
        const pin = view.captureAction('Dashboard');
        const p = view.executeAction(pin);
        rig.http
          .expectOne('api/runs/run-1/peers/start')
          .flush(
            { error: { code: 'peer-op-busy', message: 'busy' } },
            { status: 409, statusText: 'Conflict' },
          );
        await expect(p).rejects.toBeInstanceOf(ActionError);
        view.clearProblem('Dashboard');
      };

      // 1. Pointer ABA on both BusGatesController and PeerControlView: valid -> invalid -> valid must NOT resurrect.
      busBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 11, bubbles: true }),
      );
      allowBus = false;
      await pulseBusState();
      allowBus = true;
      await pulseBusState();
      busBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      expect(busCommits).toBe(0);
      pointerClick(busBtn);
      expect(busCommits).toBe(1);

      peerBtn.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, buttons: 1, pointerId: 12, bubbles: true }),
      );
      allowPeer = false;
      await pulsePeerState();
      allowPeer = true;
      await pulsePeerState();
      peerBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
      expect(peerCommits).toBe(0);
      pointerClick(peerBtn);
      expect(peerCommits).toBe(1);

      // 2. Keyboard Space (keydown -> keyup -> click) and Enter (keydown -> click -> keyup) ABA + repeat suppression.
      for (const key of [' ', 'Enter'] as const) {
        busBtn.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        busBtn.dispatchEvent(new KeyboardEvent('keydown', { key, repeat: true, bubbles: true }));
        allowBus = false;
        await pulseBusState();
        allowBus = true;
        await pulseBusState();
        if (key === ' ') {
          busBtn.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
          busBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
        } else {
          busBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
          busBtn.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
        }
        expect(busCommits).toBe(1);

        peerBtn.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        peerBtn.dispatchEvent(new KeyboardEvent('keydown', { key, repeat: true, bubbles: true }));
        allowPeer = false;
        await pulsePeerState();
        allowPeer = true;
        await pulsePeerState();
        if (key === ' ') {
          peerBtn.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
          peerBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
        } else {
          peerBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
          peerBtn.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
        }
        expect(peerCommits).toBe(1);
      }

      // Fresh Space and Enter activations after recovery commit once each.
      busBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      busBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      busBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      expect(busCommits).toBe(2);

      peerBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      peerBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      peerBtn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
      expect(peerCommits).toBe(2);

      // 3. Mid-press ECU generation change invalidates held presses on both controllers.
      busBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      peerBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      await rig.deliver({
        type: 'variables',
        run_id: rig.runId,
        variables: makeVarsPayload([
          {
            name: 'Engine',
            connected: true,
            incarnation: 'eng-2',
            connection_id: 2,
            withBusGate: true,
          },
          { name: 'Dashboard', connected: false, withBusGate: false },
        ]),
      });
      busBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      busBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      peerBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      peerBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      expect(busCommits).toBe(2);
      expect(peerCommits).toBe(2);

      // 4. Mid-press Run change invalidates held presses on both controllers.
      busBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      peerBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      rig.runId = 'run-2';
      const sess2 = rig.buildSession({
        runId: 'run-2',
        peers: [
          {
            name: 'Engine',
            connected: true,
            incarnation: 'eng-2',
            connection_id: 2,
            withBusGate: true,
          },
          { name: 'Dashboard', connected: false, withBusGate: false },
        ],
      });
      await rig.deliver(
        helloMsg({ instance: 'inst-1', session: sess2, allowed: serverAllowed(1, alreadyRunning) }),
        { type: 'synced', run_id: 'run-2', last_seq: ++rig.eventSeq },
      );
      busBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      busBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      peerBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      peerBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      expect(busCommits).toBe(2);
      expect(peerCommits).toBe(2);

      // 5. Double-submit prevention on real HTTP execution while op is in-flight.
      unbindBus();
      unbindPeer();
      const realPeerBtn = makeButton('Real Stop');
      const unbindRealPeer = view.bindButton(realPeerBtn, { peer: 'Engine' });
      pointerClick(realPeerBtn);
      pointerClick(realPeerBtn);
      await flushTicks();
      expect(rig.http.requests.length).toBe(1);
      rig.http.expectOne('api/runs/run-2/peers/stop').flush({
        instance: 'inst-1',
        run_id: 'run-2',
        peer: 'Engine',
        stopped: true,
      });
      await flushTicks();

      // 6. Mid-press WS disconnect invalidates held press (0 HTTP).
      realPeerBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      rig.socket.close();
      await flushTicks();
      realPeerBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
      realPeerBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
      await flushTicks();
      rig.http.verify();

      unbindRealPeer();
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      gates.close();
      view.close();
      opTracker.close();
    }
  });

  it('handles reentrant unbind, bindButton, controller.close, live AbortSignal, double-bind refcounts, and partial state.subscribe throws safely', async () => {
    const trackSubscriptions = <T>(target: {
      readonly subscribe: (listener: (value: T) => void, options?: never) => () => void;
    }) => {
      const mutable = target as {
        subscribe: (listener: (value: T) => void, options?: unknown) => () => void;
      };
      const orig = mutable.subscribe;
      let active = 0;
      let calls = 0;
      mutable.subscribe = (listener, options) => {
        calls += 1;
        active += 1;
        const off = orig.call(target, listener, options);
        let closed = false;
        return () => {
          if (!closed) {
            closed = true;
            active -= 1;
          }
          off();
        };
      };
      return {
        get active() {
          return active;
        },
        get calls() {
          return calls;
        },
        restore: () => {
          mutable.subscribe = orig;
        },
      };
    };

    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    const statusSpy = trackSubscriptions(rig.front.status);
    const viewStateSpy = trackSubscriptions(view.state);
    const gatesStateSpy = trackSubscriptions(gates.state);

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      let tx = true;
      const pulseBus = async () => {
        tx = !tx;
        await sendBusValues(rig, 'Engine', {
          'ecu.connected': true,
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': tx,
          'ecu.bus.CAN1.rx': true,
        });
      };

      // 1. Reentrant unbind(sibling) inside isValid skips the unbound sibling and still notifies remaining siblings.
      const btnA = makeButton('ReA');
      const btnB = makeButton('ReB');
      const btnC = makeButton('ReC');
      let triggerUnbindB = false;
      let bNotified = 0;
      let cNotified = 0;
      let unbindB: () => void = () => undefined;
      const unbindA = gates.bindButton(btnA, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        isValid: () => {
          if (triggerUnbindB) {
            triggerUnbindB = false;
            unbindB();
          }
          return true;
        },
      });
      unbindB = gates.bindButton(btnB, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        isValid: () => {
          bNotified += 1;
          return true;
        },
      });
      const unbindC = gates.bindButton(btnC, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        isValid: () => {
          cNotified += 1;
          return true;
        },
      });
      btnA.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      btnB.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      btnC.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      bNotified = 0;
      cNotified = 0;
      triggerUnbindB = true;
      await pulseBus();
      expect(bNotified).toBe(0);
      expect(cNotified).toBe(1);

      // Rebinding 1 of 2 active buttons on the same controller must NOT tear down or churn state.subscribe.
      const stateCallsBeforeRebind = gatesStateSpy.calls;
      const unbindC2 = gates.bindButton(btnC, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'tx-cut',
      });
      unbindC(); // stale unbind after replacement is an idempotent no-op
      expect(gatesStateSpy.calls).toBe(stateCallsBeforeRebind);
      expect(gatesStateSpy.active).toBe(1);
      unbindA();
      unbindC2();
      expect(gatesStateSpy.active).toBe(0);
      expect(statusSpy.active).toBe(0);

      // 2. Reentrant unbind(self) on sole button + immediate reentrant bindButton(replacement) inside isValid.
      const btnSole = makeButton('Sole');
      const btnReplacement = makeButton('Replacement');
      let triggerSelfReplace = false;
      let replacementCommits = 0;
      let unbindSole: () => void = () => undefined;
      let unbindReplacement: () => void = () => undefined;
      unbindSole = gates.bindButton(btnSole, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        isValid: () => {
          if (triggerSelfReplace) {
            triggerSelfReplace = false;
            unbindSole();
            unbindReplacement = gates.bindButton(btnReplacement, {
              peer: 'Engine',
              network: 'CAN1',
              mode: 'tx-cut',
              onCommit: () => {
                replacementCommits += 1;
              },
            });
          }
          return true;
        },
      });
      btnSole.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      triggerSelfReplace = true;
      await pulseBus();
      expect(gatesStateSpy.active).toBe(1);
      expect(statusSpy.active).toBe(1);
      pointerClick(btnReplacement);
      expect(replacementCommits).toBe(1);
      unbindReplacement();
      expect(gatesStateSpy.active).toBe(0);
      expect(statusSpy.active).toBe(0);

      // 3. Live AbortSignal unbinds and drops refcounts cleanly to 0.
      const ac = new AbortController();
      const btnAbort = makeButton('Abort');
      gates.bindButton(btnAbort, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        signal: ac.signal,
      });
      expect(gatesStateSpy.active).toBe(1);
      expect(statusSpy.active).toBe(1);
      ac.abort();
      expect(gatesStateSpy.active).toBe(0);
      expect(statusSpy.active).toBe(0);

      // 4. Synchronous state.subscribe throw on Controller B leaves active Controller A intact on shared Front.
      const btnView = makeButton('View Live');
      let viewCommits = 0;
      const unbindView = view.bindButton(btnView, {
        peer: 'Dashboard',
        onCommit: () => {
          viewCommits += 1;
        },
      });
      expect(viewStateSpy.active).toBe(1);
      expect(statusSpy.active).toBe(1);

      gatesStateSpy.restore();
      const throwingGatesSub = vi.spyOn(gates.state, 'subscribe').mockImplementationOnce(() => {
        throw new Error('gates subscribe boom');
      });
      const btnFail = makeButton('Fail Bus');
      expect(() =>
        gates.bindButton(btnFail, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' }),
      ).toThrow('gates subscribe boom');
      throwingGatesSub.mockRestore();
      expect(statusSpy.active).toBe(1);
      pointerClick(btnView);
      expect(viewCommits).toBe(1);

      // 5. Reentrant controller.close() inside isValid stops remaining buttons in that controller while keeping sibling view alive.
      const btnClose1 = makeButton('Close1');
      const btnClose2 = makeButton('Close2');
      let triggerClose = false;
      let close2Notified = 0;
      gates.bindButton(btnClose1, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        isValid: () => {
          if (triggerClose) {
            triggerClose = false;
            gates.close();
          }
          return true;
        },
      });
      gates.bindButton(btnClose2, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        isValid: () => {
          close2Notified += 1;
          return true;
        },
      });
      btnClose1.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      btnClose2.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      close2Notified = 0;
      triggerClose = true;
      await pulseBus();
      expect(close2Notified).toBe(0);
      expect(viewStateSpy.active).toBe(1);
      expect(statusSpy.active).toBe(1);

      pointerClick(btnView);
      expect(viewCommits).toBe(2);

      // 6. front.close() prevents commits and releases subscriptions cleanly on unbind.
      rig.front.close();
      pointerClick(btnView);
      expect(viewCommits).toBe(2);
      unbindView();
      expect(viewStateSpy.active).toBe(0);
      expect(statusSpy.active).toBe(0);
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      gatesStateSpy.restore();
      viewStateSpy.restore();
      statusSpy.restore();
      gates.close();
      view.close();
    }
  });

  it('aborts commit with 0 HTTP requests and 0 onCommit calls when isValid synchronously cancels via abort, unbind, rebind, controller.close, or front.close while returning true', async () => {
    type CancelMode = 'abort' | 'unbind' | 'rebind' | 'controller-close' | 'front-close';
    const modes: readonly CancelMode[] = [
      'abort',
      'unbind',
      'rebind',
      'controller-close',
      'front-close',
    ];

    for (const mode of modes) {
      // 1. PeerControlView.bindButton (both default HTTP execution and custom onCommit).
      for (const useCustomCommit of [false, true]) {
        const rig = await openRig();
        const view = createPeerControlView(rig.front);
        const btn = makeButton(`Peer ${mode}`);
        const ac = new AbortController();
        let armed = false;
        let customCommits = 0;
        let rebindCommits = 0;
        let unbind: () => void = () => undefined;
        let unbindReplacement: () => void = () => undefined;
        try {
          unbind = view.bindButton(btn, {
            peer: 'Engine',
            signal: ac.signal,
            ...(useCustomCommit
              ? {
                  onCommit: () => {
                    customCommits += 1;
                  },
                }
              : {}),
            isValid: () => {
              if (armed) {
                armed = false;
                if (mode === 'abort') ac.abort();
                else if (mode === 'unbind') unbind();
                else if (mode === 'rebind') {
                  unbindReplacement = view.bindButton(btn, {
                    peer: 'Dashboard',
                    onCommit: () => {
                      rebindCommits += 1;
                    },
                  });
                } else if (mode === 'controller-close') view.close();
                else rig.front.close();
              }
              return true;
            },
          });

          btn.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0,
              buttons: 1,
              pointerId: 51,
              bubbles: true,
            }),
          );
          armed = true;
          btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
          await flushTicks();
          rig.http.verify();
          expect(customCommits).toBe(0);
          expect(rebindCommits).toBe(0);

          if (mode === 'rebind') {
            pointerClick(btn);
            expect(rebindCommits).toBe(1);
            unbindReplacement();
          }
        } finally {
          unbindReplacement();
          unbind();
          view.close();
          btn.remove();
        }
      }

      // 2. BusGatesController.bindButton (both default HTTP write and custom onCommit).
      for (const useCustomCommit of [false, true]) {
        const rig = await openRig();
        const gates = createBusGates(rig.front);
        const btn = makeButton(`Bus ${mode}`);
        const ac = new AbortController();
        let armed = false;
        let customCommits = 0;
        let rebindCommits = 0;
        let unbind: () => void = () => undefined;
        let unbindReplacement: () => void = () => undefined;
        try {
          await sendBusValues(rig, 'Engine', {
            'ecu.connected': true,
            'ecu.bus.CAN1.connected': true,
            'ecu.bus.CAN1.tx': true,
            'ecu.bus.CAN1.rx': true,
          });
          unbind = gates.bindButton(btn, {
            peer: 'Engine',
            network: 'CAN1',
            mode: 'rx-cut',
            signal: ac.signal,
            ...(useCustomCommit
              ? {
                  onCommit: () => {
                    customCommits += 1;
                  },
                }
              : {}),
            isValid: () => {
              if (armed) {
                armed = false;
                if (mode === 'abort') ac.abort();
                else if (mode === 'unbind') unbind();
                else if (mode === 'rebind') {
                  unbindReplacement = gates.bindButton(btn, {
                    peer: 'Engine',
                    network: 'CAN1',
                    mode: 'tx-cut',
                    onCommit: () => {
                      rebindCommits += 1;
                    },
                  });
                } else if (mode === 'controller-close') gates.close();
                else rig.front.close();
              }
              return true;
            },
          });

          btn.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0,
              buttons: 1,
              pointerId: 52,
              bubbles: true,
            }),
          );
          armed = true;
          btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
          await flushTicks();
          rig.http.verify();
          expect(customCommits).toBe(0);
          expect(rebindCommits).toBe(0);

          if (mode === 'rebind') {
            pointerClick(btn);
            expect(rebindCommits).toBe(1);
            unbindReplacement();
          }
        } finally {
          unbindReplacement();
          unbind();
          gates.close();
          btn.remove();
        }
      }
    }
    expect(uncaughtWindowErrors).toEqual([]);
    expect(unhandledRejections).toEqual([]);
  });

  it('rolls back all previously installed DOM listeners and subscriptions if addEventListener throws partway through binding', async () => {
    const trackSubscriptions = <T>(target: {
      readonly subscribe: (listener: (value: T) => void, options?: never) => () => void;
    }) => {
      const mutable = target as {
        subscribe: (listener: (value: T) => void, options?: unknown) => () => void;
      };
      const orig = mutable.subscribe;
      let active = 0;
      mutable.subscribe = (listener, options) => {
        active += 1;
        const off = orig.call(target, listener, options);
        let closed = false;
        return () => {
          if (!closed) {
            closed = true;
            active -= 1;
          }
          off();
        };
      };
      return {
        get active() {
          return active;
        },
        restore: () => {
          mutable.subscribe = orig;
        },
      };
    };

    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    const btn = makeButton('Partial Throw');
    const domSpy = trackListeners([btn, document, window]);
    const statusSpy = trackSubscriptions(rig.front.status);
    const viewStateSpy = trackSubscriptions(view.state);
    const gatesStateSpy = trackSubscriptions(gates.state);

    let failClickAdd = false;
    const trackedBtnAdd: EventTarget['addEventListener'] = btn.addEventListener.bind(btn);
    btn.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      opts?: boolean | AddEventListenerOptions,
    ) => {
      if (failClickAdd && type === 'click') {
        throw new Error('click addEventListener boom');
      }
      return trackedBtnAdd(type, listener, opts);
    }) as EventTarget['addEventListener'];

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      // 1. PeerControlView.bindButton throws on the 7th listener ('click') -> 0 leaked DOM/state/Front listeners.
      failClickAdd = true;
      expect(() => view.bindButton(btn, { peer: 'Engine' })).toThrow('click addEventListener boom');
      expect(domSpy.net).toBe(0);
      expect(viewStateSpy.active).toBe(0);
      expect(statusSpy.active).toBe(0);

      // 2. BusGatesController.bindButton throws on 'click' -> 0 leaked DOM/state/Front listeners.
      expect(() =>
        gates.bindButton(btn, { peer: 'Engine', network: 'CAN1', mode: 'rx-cut' }),
      ).toThrow('click addEventListener boom');
      expect(domSpy.net).toBe(0);
      expect(gatesStateSpy.active).toBe(0);
      expect(statusSpy.active).toBe(0);

      // 3. Public bindActionButton throws on 'click' -> 0 leaked DOM/Front listeners.
      expect(() =>
        bindActionButton(rig.front, btn, {
          onCommit: () => undefined,
        }),
      ).toThrow('click addEventListener boom');
      expect(domSpy.net).toBe(0);
      expect(statusSpy.active).toBe(0);

      // 4. Subsequent bind on the same button succeeds, commits cleanly, and unwinds to 0.
      failClickAdd = false;
      let commits = 0;
      const unbind = gates.bindButton(btn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        onCommit: () => {
          commits += 1;
        },
      });
      expect(domSpy.net).toBeGreaterThan(0);
      pointerClick(btn);
      expect(commits).toBe(1);
      unbind();
      expect(domSpy.net).toBe(0);
      expect(gatesStateSpy.active).toBe(0);
      expect(statusSpy.active).toBe(0);
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      domSpy.restore();
      gatesStateSpy.restore();
      viewStateSpy.restore();
      statusSpy.restore();
      gates.close();
      view.close();
    }
  });

  it('handles self-unbind inside isValid returning false for both pointer and keyboard without throwing internal TypeError or dropping sibling invalidation', async () => {
    const rig = await openRig();
    const opTracker = createPeerOpTracker(rig.front);
    const view = createPeerControlView(rig.front, { tracker: opTracker });
    const gates = createBusGates(rig.front);

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      let tx = true;
      const pulseBus = async () => {
        tx = !tx;
        await sendBusValues(rig, 'Engine', {
          'ecu.connected': true,
          'ecu.bus.CAN1.connected': true,
          'ecu.bus.CAN1.tx': tx,
          'ecu.bus.CAN1.rx': true,
        });
      };
      const pulsePeer = async () => {
        const pin = view.captureAction('Dashboard');
        const p = view.executeAction(pin);
        rig.http
          .expectOne('api/runs/run-1/peers/start')
          .flush(
            { error: { code: 'peer-op-busy', message: 'busy' } },
            { status: 409, statusText: 'Conflict' },
          );
        await expect(p).rejects.toBeInstanceOf(ActionError);
        view.clearProblem('Dashboard');
      };

      // Test both pointer and keyboard gestures across both BusGatesController and PeerControlView.
      for (const gesture of ['pointer', 'keyboard'] as const) {
        // BusGatesController
        rig.sinkErrors.length = 0;
        const busSelfBtn = makeButton(`Bus Self ${gesture}`);
        const busSibBtn = makeButton(`Bus Sib ${gesture}`);
        let busSelfArmed = false;
        let busSibValid = true;
        let busSibCommits = 0;
        let unbindBusSelf: () => void = () => undefined;
        unbindBusSelf = gates.bindButton(busSelfBtn, {
          peer: 'Engine',
          network: 'CAN1',
          mode: 'rx-cut',
          isValid: () => {
            if (busSelfArmed) {
              busSelfArmed = false;
              unbindBusSelf();
              return false;
            }
            return true;
          },
        });
        const unbindBusSib = gates.bindButton(busSibBtn, {
          peer: 'Engine',
          network: 'CAN1',
          mode: 'tx-cut',
          isValid: () => busSibValid,
          onCommit: () => {
            busSibCommits += 1;
          },
        });

        if (gesture === 'pointer') {
          busSelfBtn.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0,
              buttons: 1,
              pointerId: 61,
              bubbles: true,
            }),
          );
        } else {
          busSelfBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        }
        busSibBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));

        busSelfArmed = true;
        busSibValid = false;
        await pulseBus();
        expect(rig.sinkErrors).toEqual([]);
        expect(uncaughtWindowErrors).toEqual([]);

        // Sibling must stay invalidated even after predicate recovers.
        busSibValid = true;
        busSibBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
        busSibBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
        expect(busSibCommits).toBe(0);
        unbindBusSib();
        busSelfBtn.remove();
        busSibBtn.remove();

        // PeerControlView
        rig.sinkErrors.length = 0;
        const peerSelfBtn = makeButton(`Peer Self ${gesture}`);
        const peerSibBtn = makeButton(`Peer Sib ${gesture}`);
        let peerSelfArmed = false;
        let peerSibValid = true;
        let peerSibCommits = 0;
        let unbindPeerSelf: () => void = () => undefined;
        unbindPeerSelf = view.bindButton(peerSelfBtn, {
          peer: 'Engine',
          isValid: () => {
            if (peerSelfArmed) {
              peerSelfArmed = false;
              unbindPeerSelf();
              return false;
            }
            return true;
          },
        });
        const unbindPeerSib = view.bindButton(peerSibBtn, {
          peer: 'Engine',
          isValid: () => peerSibValid,
          onCommit: () => {
            peerSibCommits += 1;
          },
        });

        if (gesture === 'pointer') {
          peerSelfBtn.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0,
              buttons: 1,
              pointerId: 62,
              bubbles: true,
            }),
          );
        } else {
          peerSelfBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        }
        peerSibBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));

        peerSelfArmed = true;
        peerSibValid = false;
        await pulsePeer();
        expect(rig.sinkErrors).toEqual([]);
        expect(uncaughtWindowErrors).toEqual([]);

        peerSibValid = true;
        peerSibBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
        peerSibBtn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
        expect(peerSibCommits).toBe(0);
        unbindPeerSib();
        peerSelfBtn.remove();
        peerSibBtn.remove();
      }
      expect(unhandledRejections).toEqual([]);
    } finally {
      gates.close();
      view.close();
      opTracker.close();
    }
  });

  it('prevents native Enter click from activating a replacement binding on keydown rebind or recapturing after throwing Enter capture', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      // 1. PeerControlView: Enter keydown rebind (Engine Stop -> Dashboard Start) yields 0 HTTP / 0 commits
      //    on the replacement while leaving an independent live bindActionButton sibling unblocked.
      const peerBtn = makeButton('Peer Enter Rebind');
      let peerReplacementCommits = 0;
      let peerSiblingCommits = 0;
      let unbindPeerReplacement: () => void = () => undefined;
      let armedPeerRebind = true;
      const unbindPeerOld = view.bindButton(peerBtn, {
        peer: 'Engine',
        isValid: () => {
          if (armedPeerRebind) {
            armedPeerRebind = false;
            unbindPeerReplacement = view.bindButton(peerBtn, {
              peer: 'Dashboard',
              onCommit: () => {
                peerReplacementCommits += 1;
              },
            });
          }
          return true;
        },
      });
      const unbindPeerSibling = bindActionButton(rig.front, peerBtn, {
        onCommit: () => {
          peerSiblingCommits += 1;
        },
      });

      peerBtn.focus();
      await userEvent.keyboard('{Enter}');
      await flushTicks();
      rig.http.verify();
      expect(peerReplacementCommits).toBe(0);
      expect(peerSiblingCommits).toBe(1);

      // Fresh Enter activation on the replacement binding works normally.
      peerBtn.focus();
      await userEvent.keyboard('{Enter}');
      await flushTicks();
      expect(peerReplacementCommits).toBe(1);
      expect(peerSiblingCommits).toBe(2);
      unbindPeerSibling();
      unbindPeerReplacement();
      unbindPeerOld();

      // 2. BusGatesController: Enter keydown rebind (rx-cut -> tx-cut) yields 0 HTTP / 0 commits
      //    on the replacement while leaving an independent live bindActionButton sibling unblocked.
      const busBtn = makeButton('Bus Enter Rebind');
      let busReplacementCommits = 0;
      let busSiblingCommits = 0;
      let unbindBusReplacement: () => void = () => undefined;
      let armedBusRebind = true;
      const unbindBusOld = gates.bindButton(busBtn, {
        peer: 'Engine',
        network: 'CAN1',
        mode: 'rx-cut',
        isValid: () => {
          if (armedBusRebind) {
            armedBusRebind = false;
            unbindBusReplacement = gates.bindButton(busBtn, {
              peer: 'Engine',
              network: 'CAN1',
              mode: 'tx-cut',
              onCommit: () => {
                busReplacementCommits += 1;
              },
            });
          }
          return true;
        },
      });
      const unbindBusSibling = bindActionButton(rig.front, busBtn, {
        onCommit: () => {
          busSiblingCommits += 1;
        },
      });

      busBtn.focus();
      await userEvent.keyboard('{Enter}');
      await flushTicks();
      rig.http.verify();
      expect(busReplacementCommits).toBe(0);
      expect(busSiblingCommits).toBe(1);

      busBtn.focus();
      await userEvent.keyboard('{Enter}');
      await flushTicks();
      expect(busReplacementCommits).toBe(1);
      expect(busSiblingCommits).toBe(2);
      unbindBusSibling();
      unbindBusReplacement();
      unbindBusOld();

      // 3. Throwing initial capture on Enter (bindActionButton extraIsValid throws once) ->
      //    invalidated key pin blocks recapture & commit on the throwing binding without calling preventDefault.
      const throwBtn = makeButton('Throw Enter Capture');
      throwBtn.focus();
      let throwOnce = true;
      let throwCommits = 0;
      const unbindThrow = bindActionButton(rig.front, throwBtn, {
        isValid: () => {
          if (throwOnce) {
            throwOnce = false;
            throw new Error('enter capture boom');
          }
          return true;
        },
        onCommit: () => {
          throwCommits += 1;
        },
      });

      await userEvent.keyboard('{Enter}');
      await flushTicks();
      expect(throwCommits).toBe(0);
      unbindThrow();
      // The throwing keydown listener produces one expected window error from the uncaught test throw; clear it.
      expect(uncaughtWindowErrors.length).toBe(1);
      uncaughtWindowErrors.length = 0;
      expect(unhandledRejections).toEqual([]);
    } finally {
      gates.close();
      view.close();
    }
  });

  it('blocks bindActionButton commits when front.close() runs during final isValid across mouse, Space, and Enter', async () => {
    for (const mode of ['mouse', 'space', 'enter'] as const) {
      const rig = await openRig();
      const btn = makeButton(`Action Close ${mode}`);
      let armed = false;
      let commits = 0;
      const unbind = bindActionButton(rig.front, btn, {
        isValid: () => {
          if (armed) {
            armed = false;
            rig.front.close();
          }
          return true;
        },
        onCommit: () => {
          commits += 1;
        },
      });
      try {
        if (mode === 'mouse') {
          btn.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0,
              buttons: 1,
              pointerId: 71,
              bubbles: true,
            }),
          );
          armed = true;
          btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 1, bubbles: true }));
        } else if (mode === 'space') {
          btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
          armed = true;
          btn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
          btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
        } else {
          btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          armed = true;
          btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
          btn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        }
        await flushTicks();
        expect(commits).toBe(0);

        // Binding on an already-closed front returns a no-op unbind with 0 DOM listeners.
        const closedBtn = makeButton(`Already Closed ${mode}`);
        const closedSpy = trackListeners([closedBtn, document, window]);
        let closedCommits = 0;
        const unbindClosed = bindActionButton(rig.front, closedBtn, {
          onCommit: () => {
            closedCommits += 1;
          },
        });
        expect(closedSpy.net).toBe(0);
        pointerClick(closedBtn);
        expect(closedCommits).toBe(0);
        unbindClosed();
        closedSpy.restore();
        closedBtn.remove();
      } finally {
        unbind();
        btn.remove();
      }
    }
    expect(uncaughtWindowErrors).toEqual([]);
    expect(unhandledRejections).toEqual([]);
  });

  it('unwinds immediately with 0 live listeners or commits when AbortSignal aborts synchronously during DOM addEventListener registration', async () => {
    const trackSubscriptions = <T>(target: {
      readonly subscribe: (listener: (value: T) => void, options?: never) => () => void;
    }) => {
      const mutable = target as {
        subscribe: (listener: (value: T) => void, options?: unknown) => () => void;
      };
      const orig = mutable.subscribe;
      let active = 0;
      mutable.subscribe = (listener, options) => {
        active += 1;
        const off = orig.call(target, listener, options);
        let closed = false;
        return () => {
          if (!closed) {
            closed = true;
            active -= 1;
          }
          off();
        };
      };
      return {
        get active() {
          return active;
        },
        restore: () => {
          mutable.subscribe = orig;
        },
      };
    };

    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    const statusSpy = trackSubscriptions(rig.front.status);
    const viewStateSpy = trackSubscriptions(view.state);
    const gatesStateSpy = trackSubscriptions(gates.state);

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      for (const kind of ['peer', 'bus', 'action'] as const) {
        const btn = makeButton(`Sync Abort ${kind}`);
        const domSpy = trackListeners([btn, document, window]);
        const ac = new AbortController();
        const trackedAdd: EventTarget['addEventListener'] = btn.addEventListener.bind(btn);
        btn.addEventListener = ((
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          opts?: boolean | AddEventListenerOptions,
        ) => {
          const res = trackedAdd(type, listener, opts);
          if (type === 'blur') ac.abort();
          return res;
        }) as EventTarget['addEventListener'];

        let isValidCalls = 0;
        let commits = 0;
        const unbind =
          kind === 'peer'
            ? view.bindButton(btn, {
                peer: 'Engine',
                signal: ac.signal,
                isValid: () => {
                  isValidCalls += 1;
                  return true;
                },
                onCommit: () => {
                  commits += 1;
                },
              })
            : kind === 'bus'
              ? gates.bindButton(btn, {
                  peer: 'Engine',
                  network: 'CAN1',
                  mode: 'rx-cut',
                  signal: ac.signal,
                  isValid: () => {
                    isValidCalls += 1;
                    return true;
                  },
                  onCommit: () => {
                    commits += 1;
                  },
                })
              : bindActionButton(rig.front, btn, {
                  signal: ac.signal,
                  isValid: () => {
                    isValidCalls += 1;
                    return true;
                  },
                  onCommit: () => {
                    commits += 1;
                  },
                });

        expect(domSpy.net).toBe(0);
        expect(viewStateSpy.active).toBe(0);
        expect(gatesStateSpy.active).toBe(0);
        expect(statusSpy.active).toBe(0);

        pointerClick(btn);
        await flushTicks();
        expect(isValidCalls).toBe(0);
        expect(commits).toBe(0);
        rig.http.verify();

        unbind();
        domSpy.restore();
        btn.remove();
      }
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      gatesStateSpy.restore();
      viewStateSpy.restore();
      statusSpy.restore();
      gates.close();
      view.close();
    }
  });

  it('rolls back even when a wrapper addEventListener attaches natively before throwing (first, middle, and last listener across all three binders)', async () => {
    const trackSubscriptions = <T>(target: {
      readonly subscribe: (listener: (value: T) => void, options?: never) => () => void;
    }) => {
      const mutable = target as {
        subscribe: (listener: (value: T) => void, options?: unknown) => () => void;
      };
      const orig = mutable.subscribe;
      let active = 0;
      mutable.subscribe = (listener, options) => {
        active += 1;
        const off = orig.call(target, listener, options);
        let closed = false;
        return () => {
          if (!closed) {
            closed = true;
            active -= 1;
          }
          off();
        };
      };
      return {
        get active() {
          return active;
        },
        restore: () => {
          mutable.subscribe = orig;
        },
      };
    };

    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);
    const statusSpy = trackSubscriptions(rig.front.status);
    const viewStateSpy = trackSubscriptions(view.state);
    const gatesStateSpy = trackSubscriptions(gates.state);

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      const failPoints: readonly {
        readonly target: 'doc' | 'win' | 'btn';
        readonly type: string;
      }[] = [
        { target: 'doc', type: 'pointerdown' },
        { target: 'win', type: 'keydown' },
        { target: 'btn', type: 'click' },
      ];

      for (const fp of failPoints) {
        for (const kind of ['peer', 'bus', 'action'] as const) {
          const btn = makeButton(`PostNativeThrow ${fp.type} ${kind}`);
          const domSpy = trackListeners([btn, document, window]);
          const host: EventTarget =
            fp.target === 'doc' ? document : fp.target === 'win' ? window : btn;
          const prevAdd: EventTarget['addEventListener'] = host.addEventListener.bind(host);
          let armed = true;
          host.addEventListener = ((
            type: string,
            listener: EventListenerOrEventListenerObject | null,
            opts?: boolean | AddEventListenerOptions,
          ) => {
            prevAdd(type, listener, opts);
            if (armed && type === fp.type) {
              armed = false;
              throw new Error(`post-native ${fp.type} boom`);
            }
          }) as EventTarget['addEventListener'];

          let isValidCalls = 0;
          let commits = 0;
          try {
            expect(() => {
              if (kind === 'peer') {
                view.bindButton(btn, {
                  peer: 'Engine',
                  isValid: () => {
                    isValidCalls += 1;
                    return true;
                  },
                  onCommit: () => {
                    commits += 1;
                  },
                });
              } else if (kind === 'bus') {
                gates.bindButton(btn, {
                  peer: 'Engine',
                  network: 'CAN1',
                  mode: 'rx-cut',
                  isValid: () => {
                    isValidCalls += 1;
                    return true;
                  },
                  onCommit: () => {
                    commits += 1;
                  },
                });
              } else {
                bindActionButton(rig.front, btn, {
                  isValid: () => {
                    isValidCalls += 1;
                    return true;
                  },
                  onCommit: () => {
                    commits += 1;
                  },
                });
              }
            }).toThrow(`post-native ${fp.type} boom`);

            expect(domSpy.net).toBe(0);
            expect(viewStateSpy.active).toBe(0);
            expect(gatesStateSpy.active).toBe(0);
            expect(statusSpy.active).toBe(0);

            pointerClick(btn);
            btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            btn.dispatchEvent(new MouseEvent('click', { button: 0, detail: 0, bubbles: true }));
            expect(isValidCalls).toBe(0);
            expect(commits).toBe(0);
          } finally {
            domSpy.restore();
            btn.remove();
          }
        }
      }
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      gatesStateSpy.restore();
      viewStateSpy.restore();
      statusSpy.restore();
      gates.close();
      view.close();
    }
  });

  it('delivers Enter, Space, mouse click, and programmatic click to both simultaneous standalone bindActionButton registrations on one button', async () => {
    const rig = await openRig();
    const btn = makeButton('Dual Action');
    let firstCommits = 0;
    let secondCommits = 0;
    const unbindFirst = bindActionButton(rig.front, btn, {
      onCommit: () => {
        firstCommits += 1;
      },
    });
    const unbindSecond = bindActionButton(rig.front, btn, {
      onCommit: () => {
        secondCommits += 1;
      },
    });

    try {
      btn.focus();
      await userEvent.keyboard('{Enter}');
      await flushTicks();
      expect(firstCommits).toBe(1);
      expect(secondCommits).toBe(1);

      btn.focus();
      await userEvent.keyboard(' ');
      await flushTicks();
      expect(firstCommits).toBe(2);
      expect(secondCommits).toBe(2);

      await userEvent.click(btn);
      await flushTicks();
      expect(firstCommits).toBe(3);
      expect(secondCommits).toBe(3);

      btn.click();
      await flushTicks();
      expect(firstCommits).toBe(4);
      expect(secondCommits).toBe(4);

      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      unbindFirst();
      unbindSecond();
      btn.remove();
    }
  });

  it('aborts commit with 0 HTTP requests and 0 onCommit calls if any final isValid or post-startOptions isValid disables the button while returning true', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      for (const disableMode of ['disabled', 'aria-disabled'] as const) {
        const disableBtn = (btn: HTMLButtonElement) => {
          if (disableMode === 'disabled') btn.disabled = true;
          else btn.setAttribute('aria-disabled', 'true');
        };

        // 1. Disable on 2nd (bindPinnedButtonGesture) and 3rd (bindControllerButton) isValid invocation.
        for (const kind of ['peer', 'bus', 'action'] as const) {
          const triggerInvocations = kind === 'action' ? [2] : [2, 3];
          for (const targetCall of triggerInvocations) {
            const btn = makeButton(`Disable ${kind} ${disableMode} #${targetCall}`);
            let calls = 0;
            let commits = 0;
            const onIsValid = () => {
              calls += 1;
              if (calls === targetCall) disableBtn(btn);
              return true;
            };
            const unbind =
              kind === 'peer'
                ? view.bindButton(btn, {
                    peer: 'Engine',
                    isValid: onIsValid,
                    onCommit: () => {
                      commits += 1;
                    },
                  })
                : kind === 'bus'
                  ? gates.bindButton(btn, {
                      peer: 'Engine',
                      network: 'CAN1',
                      mode: 'rx-cut',
                      isValid: onIsValid,
                      onCommit: () => {
                        commits += 1;
                      },
                    })
                  : bindActionButton(rig.front, btn, {
                      isValid: onIsValid,
                      onCommit: () => {
                        commits += 1;
                      },
                    });

            try {
              pointerClick(btn);
              await flushTicks();
              expect(calls).toBeGreaterThanOrEqual(targetCall);
              expect(commits).toBe(0);
              rig.http.verify();
            } finally {
              unbind();
              btn.remove();
            }
          }
        }

        // 2. PeerControlView dynamic startOptions(): disable on 4th isValid invocation (post-startOptions).
        const startBtn = makeButton(`Disable StartOptions ${disableMode}`);
        let startIsValidCalls = 0;
        let startOptionsCalled = 0;
        const unbindStart = view.bindButton(startBtn, {
          peer: 'Dashboard',
          startOptions: () => {
            startOptionsCalled += 1;
            return { keepInputs: 'all' };
          },
          isValid: () => {
            startIsValidCalls += 1;
            if (startIsValidCalls === 4) disableBtn(startBtn);
            return true;
          },
        });
        try {
          pointerClick(startBtn);
          await flushTicks();
          expect(startOptionsCalled).toBe(1);
          expect(startIsValidCalls).toBe(4);
          rig.http.verify();
        } finally {
          unbindStart();
          startBtn.remove();
        }
      }
      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      gates.close();
      view.close();
    }
  });

  it('never blocks Enter or Space on a live sibling binding when another binding on the same button has a closed Front or synchronously aborts, unbinds, or throws during keydown capture', async () => {
    // 1. Closed-Front binding + live sibling bindActionButton in both registration orders -> 2/2 Enter+Space commits.
    for (const order of ['closed-first', 'live-first'] as const) {
      const closedRig = await openRig();
      const liveRig = await openRig();
      const btn = makeButton(`ClosedSibling ${order}`);
      let closedCommits = 0;
      let liveCommits = 0;
      let unbindClosed: () => void = () => undefined;
      let unbindLive: () => void = () => undefined;
      try {
        if (order === 'closed-first') {
          unbindClosed = bindActionButton(closedRig.front, btn, {
            onCommit: () => {
              closedCommits += 1;
            },
          });
          unbindLive = bindActionButton(liveRig.front, btn, {
            onCommit: () => {
              liveCommits += 1;
            },
          });
        } else {
          unbindLive = bindActionButton(liveRig.front, btn, {
            onCommit: () => {
              liveCommits += 1;
            },
          });
          unbindClosed = bindActionButton(closedRig.front, btn, {
            onCommit: () => {
              closedCommits += 1;
            },
          });
        }

        // Close closedRig.front while both bindings are attached.
        closedRig.front.close();

        btn.focus();
        await userEvent.keyboard('{Enter}');
        await flushTicks();
        expect(liveCommits).toBe(1);
        expect(closedCommits).toBe(0);

        btn.focus();
        await userEvent.keyboard(' ');
        await flushTicks();
        expect(liveCommits).toBe(2);
        expect(closedCommits).toBe(0);
      } finally {
        unbindClosed();
        unbindLive();
        btn.remove();
      }
    }

    // 2. Sibling that synchronously aborts, self-unbinds, or throws during keydown isValid ->
    //    live sibling still receives Enter and Space (2/2 commits) while cancelled/throwing sibling gets 0.
    for (const fault of ['abort', 'unbind', 'throw'] as const) {
      const rig = await openRig();
      const btn = makeButton(`FaultSibling ${fault}`);
      let liveCommits = 0;
      let faultCommits = 0;
      const unbindLive = bindActionButton(rig.front, btn, {
        onCommit: () => {
          liveCommits += 1;
        },
      });
      try {
        for (const keySeq of ['{Enter}', ' '] as const) {
          const ac = new AbortController();
          let unbindFault: () => void = () => undefined;
          let armed = true;
          unbindFault = bindActionButton(rig.front, btn, {
            signal: ac.signal,
            isValid: () => {
              if (armed) {
                armed = false;
                if (fault === 'abort') ac.abort();
                else if (fault === 'unbind') unbindFault();
                else throw new Error('sibling keydown capture boom');
              }
              return true;
            },
            onCommit: () => {
              faultCommits += 1;
            },
          });

          btn.focus();
          await userEvent.keyboard(keySeq);
          await flushTicks();
          unbindFault();
        }
        expect(liveCommits).toBe(2);
        expect(faultCommits).toBe(0);
        if (fault === 'throw') {
          expect(uncaughtWindowErrors.length).toBe(2);
          uncaughtWindowErrors.length = 0;
        }
      } finally {
        unbindLive();
        btn.remove();
      }
    }
    expect(uncaughtWindowErrors).toEqual([]);
    expect(unhandledRejections).toEqual([]);
  });

  it('allows standalone programmatic button.click() immediately after a Space keydown rebind or cancelled Enter rebind across PeerControlView and BusGatesController', async () => {
    const rig = await openRig();
    const view = createPeerControlView(rig.front);
    const gates = createBusGates(rig.front);

    try {
      await sendBusValues(rig, 'Engine', {
        'ecu.connected': true,
        'ecu.bus.CAN1.connected': true,
        'ecu.bus.CAN1.tx': true,
        'ecu.bus.CAN1.rx': true,
      });

      // 1. PeerControlView: Space keydown rebind (Engine -> Dashboard), then standalone b.click() -> 1/1 HTTP Start.
      {
        const btn = makeButton('Peer Space Rebind Click');
        let armed = true;
        let unbindReplacement: () => void = () => undefined;
        const unbindOld = view.bindButton(btn, {
          peer: 'Engine',
          isValid: () => {
            if (armed) {
              armed = false;
              unbindReplacement = view.bindButton(btn, { peer: 'Dashboard' });
            }
            return true;
          },
        });
        try {
          btn.focus();
          await userEvent.keyboard(' ');
          await flushTicks();
          rig.http.verify();

          btn.click();
          await flushTicks();
          expect(rig.http.requests.map((r) => r.request.path)).toEqual([
            'api/runs/run-1/peers/start',
          ]);
          expect(rig.http.requests[0]!.request.body).toMatchObject({ peer: 'Dashboard' });
          rig.http.expectOne('api/runs/run-1/peers/start').flush({
            instance: 'inst-1',
            run_id: 'run-1',
            peer: 'Dashboard',
            connection_id: 41,
            incarnation: 'dash-41',
          });
          await flushTicks();
        } finally {
          unbindReplacement();
          unbindOld();
          btn.remove();
        }
      }

      // 2. BusGatesController: Space keydown rebind (rx-cut -> tx-cut), then standalone b.click() -> 1/1 HTTP write.
      {
        const btn = makeButton('Bus Space Rebind Click');
        let armed = true;
        let unbindReplacement: () => void = () => undefined;
        const unbindOld = gates.bindButton(btn, {
          peer: 'Engine',
          network: 'CAN1',
          mode: 'rx-cut',
          isValid: () => {
            if (armed) {
              armed = false;
              unbindReplacement = gates.bindButton(btn, {
                peer: 'Engine',
                network: 'CAN1',
                mode: 'tx-cut',
              });
            }
            return true;
          },
        });
        try {
          btn.focus();
          await userEvent.keyboard(' ');
          await flushTicks();
          rig.http.verify();

          btn.click();
          await flushTicks();
          expect(rig.http.requests.map((r) => r.request.path)).toEqual(['api/write']);
          const writeReq = rig.http.expectOne('api/write');
          expect(writeReq.request.body).toMatchObject({
            writes: {
              Engine: {
                'ecu.bus.CAN1.connected': true,
                'ecu.bus.CAN1.tx': false,
                'ecu.bus.CAN1.rx': true,
              },
            },
          });
          writeReq.flush({ run_id: 'run-1', seq: 91 });
          await flushTicks();
        } finally {
          unbindReplacement();
          unbindOld();
          btn.remove();
        }
      }

      // 3. Cancelled Enter rebind (keydown listener calls preventDefault after rebind) -> immediate standalone b.click() commits 1/1 HTTP.
      {
        const btn = makeButton('Cancelled Enter Rebind Click');
        let armed = true;
        let unbindReplacement: () => void = () => undefined;
        const unbindOld = view.bindButton(btn, {
          peer: 'Engine',
          isValid: () => {
            if (armed) {
              armed = false;
              unbindReplacement = view.bindButton(btn, { peer: 'Dashboard' });
            }
            return true;
          },
        });
        const cancelEnter = (event: KeyboardEvent) => {
          if (event.key === 'Enter') event.preventDefault();
        };
        btn.addEventListener('keydown', cancelEnter);
        try {
          btn.focus();
          await userEvent.keyboard('{Enter}');
          // Call b.click() synchronously right after cancelled Enter (no timer wait needed).
          btn.click();
          await flushTicks();
          expect(rig.http.requests.map((r) => r.request.path)).toEqual([
            'api/runs/run-1/peers/start',
          ]);
          expect(rig.http.requests[0]!.request.body).toMatchObject({ peer: 'Dashboard' });
          rig.http.expectOne('api/runs/run-1/peers/start').flush({
            instance: 'inst-1',
            run_id: 'run-1',
            peer: 'Dashboard',
            connection_id: 42,
            incarnation: 'dash-42',
          });
          await flushTicks();
        } finally {
          btn.removeEventListener('keydown', cancelEnter);
          unbindReplacement();
          unbindOld();
          btn.remove();
        }
      }

      expect(uncaughtWindowErrors).toEqual([]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      gates.close();
      view.close();
    }
  });
});
