import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { clientVariableBinder } from './client';
import { ActionError, createFront } from './index';
import { HttpError } from './low';
import { bindMomentary, createMomentary } from './ui';
import type { Front } from './index';
import type { MomentaryControl } from './ui';
import { WATCH_PERIOD_MS_MAX, WATCH_PERIOD_MS_MIN } from './variables';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { serverAllowed } from './testing/front-harness';
import {
  RUNNING_STATE,
  type StreamDeliver,
  createStreamDeliver,
  makeStateEventMsg,
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';

const SCHEMA = [
  makeVarDef('cab.horn', { type: 'bool' }),
  makeVarDef('cab.pedal', { type: 'real', unit: '%', min: 0, max: 100 }),
  makeVarDef('cab.mode', {
    type: 'enum',
    enum: [
      { name: 'off', value: 0 },
      { name: 'on', value: 1 },
    ],
  }),
  makeVarDef('cab.speed', { type: 'integer', role: 'output', writable: false, unit: 'rpm' }),
];

const runningState = RUNNING_STATE;
const pausedState = { ...runningState, seq: 6, rev: 6, paused: true, paused_at_ms: 120 };
const variablesSummary = (state = 'ready', connected = true) =>
  makeVariablesSummary([{ name: 'Cab', connected, variables: SCHEMA }], state);
const hello = (
  runId = 1,
  launcherState: object = runningState,
  opts: { instance?: string; state?: string; connected?: boolean; result?: object | null } = {},
) => {
  const runState = opts.state ?? 'running';
  return makeVarHello(
    makeVarSession(runId, {
      state: runState,
      launcher: {
        mode: 'cold',
        pid: runId,
        running: runState === 'running',
        process_alive: runState === 'running',
        exit_code: runState === 'ended' ? 0 : runState === 'crashed' ? 1 : null,
        signal: null,
        silent_s: null,
      },
      launcher_state: launcherState,
      result: opts.result ?? null,
      variables: variablesSummary('ready', opts.connected ?? true),
    }),
    opts.instance !== undefined ? { instance: opts.instance } : {},
  );
};
const helloNoRun = (instance = 'x') =>
  makeVarHello(null, {
    instance,
    allowed: serverAllowed(0, { ok: true, reason: null, message: null }),
  });
const synced = (runId: number | null = 1) => makeSynced(runId);
const stateEvent = (launcherState: object, runId = 1) => makeStateEventMsg(launcherState, runId);
const resultEvent = (runId = 1) => ({
  type: 'event',
  run_id: String(runId),
  event: {
    event: 'result',
    seq: 20,
    t_ms: 200,
    result: {
      vehicle_sil_run: 3,
      result: 'stopped',
      end: 'stopped',
      ok: true,
      message: 'stopped by operator',
      errors: 0,
      warnings: 0,
      participants: [],
      findings: [],
      scenario: null,
    },
  },
});
const valuesMsg = (sampleMs: number, map: Record<string, number | boolean>, runId = 1) =>
  makeValuesMsg(1, sampleMs, false, { Cab: { sample_ms: sampleMs, values: map } }, runId);

const expectActionError = (fn: () => unknown, code: string) => {
  try {
    fn();
    expect.unreachable(`expected ActionError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(ActionError);
    expect((error as ActionError).code).toBe(code);
    expect((error as ActionError).outcome).toBe('refused');
  }
};

class MockClassList {
  private readonly classes = new Set<string>();
  toggle(name: string, force?: boolean): boolean {
    if (force === true) {
      this.classes.add(name);
      return true;
    }
    if (force === false) {
      this.classes.delete(name);
      return false;
    }
    if (this.classes.has(name)) {
      this.classes.delete(name);
      return false;
    }
    this.classes.add(name);
    return true;
  }
  remove(name: string): void {
    this.classes.delete(name);
  }
  contains(name: string): boolean {
    return this.classes.has(name);
  }
}

class MockElement extends EventTarget {
  disabled = false;
  readonly classList = new MockClassList();
  readonly captured = new Set<number>();
  readonly ownerDocument: MockDocument | null;
  constructor(ownerDocument: MockDocument | null = null) {
    super();
    this.ownerDocument = ownerDocument;
  }
  setPointerCapture(id: number): void {
    this.captured.add(id);
  }
  hasPointerCapture(id: number): boolean {
    return this.captured.has(id);
  }
  releasePointerCapture(id: number): void {
    this.captured.delete(id);
  }
}

class MockDocument extends EventTarget {
  visibilityState: 'visible' | 'hidden' = 'visible';
  readonly defaultView: MockWindow;
  constructor(win: MockWindow) {
    super();
    this.defaultView = win;
  }
}

class MockWindow extends EventTarget {}

function mockPointerEvent(
  type: string,
  init: { pointerId?: number; pointerType?: string; button?: number } = {},
): Event {
  const event = new Event(type);
  Object.assign(event, {
    pointerId: init.pointerId ?? 1,
    pointerType: init.pointerType ?? 'mouse',
    button: init.button ?? 0,
  });
  return event;
}

function mockKeyEvent(
  type: string,
  init: {
    code: string;
    repeat?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    target?: object | null;
  },
): Event {
  const event = new Event(type);
  Object.assign(event, {
    code: init.code,
    repeat: init.repeat ?? false,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    altKey: init.altKey ?? false,
  });
  if (init.target !== undefined) {
    Object.defineProperty(event, 'target', { value: init.target, configurable: true });
  }
  return event;
}

describe('createMomentary', () => {
  let http: FakeHttp;
  let sockets: FakeWebSockets;
  let front: Front;
  let sinkErrors: unknown[];
  let deliver: StreamDeliver;

  beforeEach(() => {
    vi.useFakeTimers();
    sinkErrors = [];
    http = new FakeHttp();
    sockets = new FakeWebSockets();
    front = createFrontWithTransport({
      baseUrl: 'http://localhost:8080',
      autoConnect: false,
      http: http.transport,
      socket: sockets.factory,
      onError: (error) => {
        sinkErrors.push(error);
      },
    });
    getLowClient(front).connect();
    sockets.last().open();
    deliver = createStreamDeliver(() => sockets.last());
  });

  afterEach(() => {
    front.close();
    vi.useRealTimers();
  });

  const sentMessages = () => sockets.last().sent as Record<string, unknown>[];
  const watchMessages = () => sentMessages().filter((m) => m['type'] === 'watch');
  const unwatchMessages = () => sentMessages().filter((m) => m['type'] === 'unwatch');

  const reconnect = async (...messages: Record<string, unknown>[]) => {
    sockets.last().close();
    await vi.advanceTimersByTimeAsync(2000);
    sockets.last().open();
    deliver.reset();
    await deliver(...messages);
  };

  it('validates front, ref, createMomentary options, release options, and source synchronously', async () => {
    await deliver(hello(1), synced(1));

    expectActionError(() => createMomentary(null as never, 'Cab.cab.horn'), 'invalid-argument');
    expectActionError(() => createMomentary(front, 'bad'), 'invalid-argument');
    expectActionError(() => createMomentary(front, '.horn'), 'invalid-argument');
    expectActionError(() => createMomentary(front, 'Cab.'), 'invalid-argument');
    expectActionError(() => createMomentary(front, null as never), 'invalid-argument');
    expectActionError(() => createMomentary(front, [] as never), 'invalid-argument');
    expectActionError(() => createMomentary(front, { peer: '', name: 'x' }), 'invalid-argument');
    expectActionError(() => createMomentary(front, { peer: 'Cab', name: '' }), 'invalid-argument');
    expectActionError(
      () => createMomentary(front, { peer: 1, name: 'x' } as never),
      'invalid-argument',
    );

    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', null as never),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', [] as never),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', new Date() as never),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { extra: true } as never),
      'unknown-field',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { on: Number.NaN }),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { off: Number.POSITIVE_INFINITY }),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { on: null as never }),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { allowWhilePaused: 'yes' as never }),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { releaseOnReconnect: 1 as never } as never),
      'unknown-field',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { periodMs: WATCH_PERIOD_MS_MIN - 1 }),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { periodMs: WATCH_PERIOD_MS_MAX + 1 }),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { periodMs: Number.NaN }),
      'invalid-argument',
    );
    expectActionError(
      () => createMomentary(front, 'Cab.cab.horn', { onError: 'nope' as never }),
      'invalid-argument',
    );
    expect(watchMessages()).toHaveLength(0);

    const ctrl = createMomentary(front, { peer: 'Cab', name: 'cab.horn' });
    expectActionError(() => ctrl.press(123 as never), 'invalid-argument');
    expectActionError(() => ctrl.release(123 as never), 'invalid-argument');
    expectActionError(() => ctrl.release('default', null as never), 'invalid-argument');
    expectActionError(() => ctrl.release('default', [] as never), 'invalid-argument');
    expectActionError(() => ctrl.release('default', { extra: true } as never), 'unknown-field');
    expectActionError(
      () => ctrl.release('default', { keepalive: 'yes' as never }),
      'invalid-argument',
    );
    expectActionError(() => ctrl.releaseAll({ extra: true } as never), 'unknown-field');
    expectActionError(() => ctrl.releaseAll({ keepalive: 1 as never }), 'invalid-argument');
    ctrl.close();
  });

  it('forwards periodMs, uses low.variables.enqueue directly, and never pollutes view.problem', async () => {
    await deliver(hello(1), synced(1));
    const frontVar = front.variable('Cab.cab.horn');
    const varEnqueueSpy = vi.spyOn(frontVar, 'enqueue');
    const varWriteSpy = vi.spyOn(frontVar, 'write');

    const ctrl = createMomentary(front, 'Cab.cab.horn', { periodMs: 20 });
    await Promise.resolve();
    expect(watchMessages()).toContainEqual({
      type: 'watch',
      id: 1,
      variables: [{ peer: 'Cab', name: 'cab.horn' }],
      period_ms: 20,
    });

    ctrl.press();
    expect(varEnqueueSpy).not.toHaveBeenCalled();
    expect(varWriteSpy).not.toHaveBeenCalled();
    expect(ctrl.state.get()).toMatchObject({ pressed: true, writing: true, enabled: true });

    http
      .expectOne('api/write')
      .flush(
        { error: { code: 'write-busy', message: 'ECU busy', detail: null } },
        { status: 409, statusText: 'Conflict' },
      );
    await Promise.resolve();
    await Promise.resolve();

    expect(ctrl.state.get().problem).toEqual({ code: 'write-busy', message: 'ECU busy' });
    expect(ctrl.state.get().view.problem).toBeNull();
    expect(frontVar.get().problem).toBeNull();
    ctrl.close();
  });

  it('serializes fast tap (press -> release while on is in-flight) so true always precedes false', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');

    ctrl.press();
    expect(ctrl.state.get()).toMatchObject({ pressed: true, writing: true });
    expect(http.requests).toHaveLength(1);
    const onReq = http.expectOne('api/write');
    expect(onReq.request.body).toMatchObject({
      writes: { Cab: { 'cab.horn': true } },
    });

    // Release before 'on' HTTP settles: must NOT start a competing concurrent POST
    ctrl.release();
    expect(ctrl.state.get()).toMatchObject({ pressed: false, writing: true });
    http.expectNone('api/write');

    // Once 'on' settles, 'off' fires immediately
    onReq.flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    const offReq = http.expectOne('api/write');
    expect(offReq.request.body).toMatchObject({
      writes: { Cab: { 'cab.horn': false } },
    });
    offReq.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();

    http.expectNone('api/write');
    expect(ctrl.state.get()).toMatchObject({ pressed: false, writing: false });
    ctrl.close();
  });

  it('enforces U2 ON -> OFF ordering on rapid press -> release -> press while in-flight without skipping off', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');

    ctrl.press();
    const onReq = http.expectOne('api/write');
    ctrl.release();
    // U2: re-press while pendingOff is recorded is refused so OFF is never overwritten
    ctrl.press();
    expect(ctrl.state.get().pressed).toBe(false);

    onReq.flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();
    const offReq = http.expectOne('api/write');
    expect(offReq.request.body).toMatchObject({
      writes: { Cab: { 'cab.horn': false } },
    });
    // U2: re-press while OFF is in-flight is also refused
    ctrl.press();
    expect(ctrl.state.get().pressed).toBe(false);
    offReq.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();
    http.expectNone('api/write');
    expect(ctrl.state.get()).toMatchObject({
      pressed: false,
      writing: false,
      release_unconfirmed: false,
    });

    ctrl.close();
  });

  it('tracks multi-source refcount (strings & symbols) and releases only when last source leaves', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const sym = Symbol('gamepad');

    ctrl.press('pointer:1');
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    // Second source joins -> no redundant write
    ctrl.press(sym);
    http.expectNone('api/write');
    expect(ctrl.state.get().pressed).toBe(true);

    // Releasing unknown source does nothing
    ctrl.release('unknown');
    http.expectNone('api/write');
    expect(ctrl.state.get().pressed).toBe(true);

    // Releasing first source keeps pressed while sym is still held
    ctrl.release('pointer:1');
    http.expectNone('api/write');
    expect(ctrl.state.get().pressed).toBe(true);

    // Releasing last source triggers 'off'
    ctrl.release(sym);
    const offReq = http.expectOne('api/write');
    expect(offReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    offReq.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get().pressed).toBe(false);

    // releaseAll clears multiple sources in one step
    ctrl.press('a');
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await Promise.resolve();
    await Promise.resolve();
    ctrl.press('b');
    ctrl.releaseAll();
    const offAllReq = http.expectOne('api/write');
    expect(offAllReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    offAllReq.flush({ run_id: '1', operation: 4 });
    await Promise.resolve();
    ctrl.close();
  });

  it('supports custom numeric and enum WriteValues', async () => {
    await deliver(hello(1), synced(1));
    const pedal = createMomentary(front, 'Cab.cab.pedal', { on: 100, off: 0 });
    const mode = createMomentary(front, 'Cab.cab.mode', { on: 'on', off: 'off' });

    pedal.press();
    const pOn = http.expectOne('api/write');
    expect(pOn.request.body).toMatchObject({ writes: { Cab: { 'cab.pedal': 100 } } });
    pOn.flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();
    pedal.release();
    const pOff = http.expectOne('api/write');
    expect(pOff.request.body).toMatchObject({ writes: { Cab: { 'cab.pedal': 0 } } });
    pOff.flush({ run_id: '1', operation: 2 });

    mode.press();
    const mOn = http.expectOne('api/write');
    expect(mOn.request.body).toMatchObject({ writes: { Cab: { 'cab.mode': 'on' } } });
    mOn.flush({ run_id: '1', operation: 3 });
    await Promise.resolve();
    await Promise.resolve();
    mode.release();
    const mOff = http.expectOne('api/write');
    expect(mOff.request.body).toMatchObject({ writes: { Cab: { 'cab.mode': 'off' } } });
    mOff.flush({ run_id: '1', operation: 4 });

    await Promise.resolve();
    pedal.close();
    mode.close();
  });

  it('releases cleanly via enqueue (no hang) on running -> paused when allowWhilePaused is false', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');

    ctrl.press();
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get()).toMatchObject({ pressed: true, enabled: true });

    // Transition running -> paused
    await deliver(stateEvent(pausedState, 1));
    expect(ctrl.state.get()).toMatchObject({
      pressed: false,
      enabled: false,
      reason: { code: 'paused' },
      writing: true,
    });

    // Release POST is sent immediately while paused and settles on HTTP response without needing applied()
    const offReq = http.expectOne('api/write');
    expect(offReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    offReq.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get()).toMatchObject({ pressed: false, writing: false, enabled: false });

    // Press while paused is ignored
    ctrl.press();
    http.expectNone('api/write');
    expect(ctrl.state.get().pressed).toBe(false);

    ctrl.close();
  });

  it('serializes off after in-flight on when transitioning running -> paused mid-flight', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');

    ctrl.press();
    const onReq = http.expectOne('api/write');

    await deliver(stateEvent(pausedState, 1));
    expect(ctrl.state.get()).toMatchObject({ pressed: false, enabled: false, writing: true });
    http.expectNone('api/write');

    onReq.flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    const offReq = http.expectOne('api/write');
    expect(offReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    offReq.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get().writing).toBe(false);
    ctrl.close();
  });

  it('allows press and release while paused when allowWhilePaused is true', async () => {
    await deliver(hello(1, pausedState), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn', { allowWhilePaused: true });
    expect(ctrl.state.get()).toMatchObject({ enabled: true, reason: null });

    ctrl.press();
    const onReq = http.expectOne('api/write');
    expect(onReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': true } } });
    onReq.flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get()).toMatchObject({ pressed: true, writing: false });

    ctrl.release();
    const offReq = http.expectOne('api/write');
    expect(offReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    offReq.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get()).toMatchObject({ pressed: false, writing: false });

    ctrl.close();
  });

  it('clears state cleanly on ended, crashed, and none without sending futile off or polluting problem', async () => {
    const errors: ActionError[] = [];
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn', { onError: (e) => errors.push(e) });

    ctrl.press();
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    await deliver(resultEvent(1));
    expect(front.status.get().run).toBe('ended');
    http.expectNone('api/write');
    expect(ctrl.state.get()).toMatchObject({
      pressed: false,
      writing: false,
      enabled: false,
      problem: null,
    });
    expect(errors).toHaveLength(0);

    // New run -> crashed mid-flight: no futile off and no problem pollution
    await deliver(hello(2), synced(2));
    ctrl.press();
    const pendingOn = http.expectOne('api/write');
    await deliver(hello(2, runningState, { state: 'crashed' }), synced(2));
    pendingOn.flush(
      { error: { code: 'not-running', message: 'not running', detail: null } },
      { status: 409, statusText: 'Conflict' },
    );
    await Promise.resolve();
    await Promise.resolve();
    http.expectNone('api/write');
    expect(ctrl.state.get()).toMatchObject({
      pressed: false,
      writing: false,
      enabled: false,
      problem: null,
    });
    expect(errors).toHaveLength(0);

    // No run (none)
    await deliver(helloNoRun(), synced(null));
    expect(ctrl.state.get()).toMatchObject({ pressed: false, enabled: false, problem: null });
    http.expectNone('api/write');
    ctrl.close();
  });

  it('bypasses inFlight on pagehide keepalive:true, clears desired, and ignores late on settlement', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');

    // Idle releaseAll({ keepalive: true }) sends nothing
    ctrl.releaseAll({ keepalive: true });
    http.expectNone('api/write');

    // Press starts 'on' (stays in-flight)
    ctrl.press();
    const onReq = http.expectOne('api/write');
    expect(onReq.request.keepalive).toBeUndefined();

    // pagehide fires while 'on' is still in-flight -> immediately sends keepalive 'off'
    ctrl.releaseAll({ keepalive: true });
    const keepaliveOff = http.expectOne('api/write');
    expect(keepaliveOff.request.keepalive).toBe(true);
    expect(keepaliveOff.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });

    // Late 'on' resolution after keepalive 'off' resolves FIRST (out-of-order HTTP settlement)
    // must NOT re-trigger 'off' or corrupt state
    keepaliveOff.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    onReq.flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();
    http.expectNone('api/write');
    expect(ctrl.state.get()).toMatchObject({ pressed: false, writing: false });

    // If page survived (e.g. bfcache), pressing again still sends 'on'
    ctrl.press();
    const secondOn = http.expectOne('api/write');
    expect(secondOn.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': true } } });
    secondOn.flush({ run_id: '1', operation: 3 });
    await Promise.resolve();
    await Promise.resolve();

    // Ended run: keepalive releaseAll sends nothing
    await deliver(resultEvent(1));
    ctrl.releaseAll({ keepalive: true });
    http.expectNone('api/write');

    ctrl.close();
  });

  it('sends zero compensating off on reconnect after offline release or uncertain on/off and reports release_unconfirmed (U2)', async () => {
    const errors: ActionError[] = [];
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn', { onError: (e) => errors.push(e) });

    // 1. Offline release -> release_unconfirmed = true, 0 compensating off on reconnect
    ctrl.press();
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    sockets.last().close();
    expect(front.status.get().link).toBe('offline');
    ctrl.release();
    http.expectNone('api/write');
    expect(ctrl.state.get().release_unconfirmed).toBe(true);

    await vi.advanceTimersByTimeAsync(2000);
    sockets.last().open();
    deliver.reset();
    await deliver(hello(1), synced(1));
    http.expectNone('api/write');
    expect(ctrl.state.get().release_unconfirmed).toBe(true);

    // Subsequent values update does NOT trigger automatic compensating off
    await deliver(valuesMsg(100, { 'cab.horn': true }));
    http.expectNone('api/write');

    // 2. Failed 'off' with network error -> release_unconfirmed = true, 0 retries on values or reconnect
    ctrl.press();
    http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();
    ctrl.release();
    http.expectOne('api/write').fail(HttpError.noAnswer('POST', 'api/write', 5000));
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get()).toMatchObject({ release_unconfirmed: true });
    expect(ctrl.state.get().problem).not.toBeNull();
    expect(errors.at(-1)?.outcome).toBe('unknown');

    await deliver(valuesMsg(200, { 'cab.horn': true }));
    http.expectNone('api/write');
    await reconnect(hello(1), synced(1));
    http.expectNone('api/write');
    expect(ctrl.state.get().release_unconfirmed).toBe(true);

    // 3. Reconnect to different run clears release_unconfirmed with 0 writes
    await reconnect(hello(2), synced(2));
    http.expectNone('api/write');
    expect(ctrl.state.get().release_unconfirmed).toBe(false);

    // 4. Reconnect to different instance with same run_id sends 0 writes and clears release_unconfirmed
    ctrl.press();
    http.expectOne('api/write').flush({ run_id: '2', operation: 3 });
    await Promise.resolve();
    await Promise.resolve();
    await reconnect(hello(2, runningState, { instance: 'server-b' }), synced(2));
    http.expectNone('api/write');
    expect(ctrl.state.get().release_unconfirmed).toBe(false);

    ctrl.close();
  });

  it('clears state and ignores stale in-flight writes on run switch', async () => {
    const errors: ActionError[] = [];
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn', { onError: (e) => errors.push(e) });

    ctrl.press();
    const staleOn = http.expectOne('api/write');

    // Switch directly to run 2 while run 1 write is still in-flight
    await deliver(hello(2), synced(2));
    expect(ctrl.state.get()).toMatchObject({
      pressed: false,
      writing: false,
      enabled: true,
      problem: null,
    });

    // Late rejection of run 1 write is ignored
    staleOn.fail(HttpError.noAnswer('POST', 'api/write', 5000));
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toHaveLength(0);
    expect(ctrl.state.get().problem).toBeNull();
    http.expectNone('api/write');
    ctrl.close();
  });

  it('handles close() cleanly when idle, pressed, in-flight, and offline, and is idempotent', async () => {
    const errors: ActionError[] = [];
    await deliver(hello(1), synced(1));

    // 1. Idle close: unsubscribes and sends 0 writes
    const idle = createMomentary(front, 'Cab.cab.horn');
    await Promise.resolve();
    expect(watchMessages()).toHaveLength(1);
    idle.close();
    idle.close(); // idempotent
    await Promise.resolve();
    expect(unwatchMessages()).toHaveLength(1);
    http.expectNone('api/write');
    expect(idle.state.get()).toMatchObject({ enabled: false, reason: { code: 'closed' } });
    // Subsequent press/release after close are no-ops
    idle.press();
    idle.release();
    idle.releaseAll();
    http.expectNone('api/write');

    // 2. Pressed close: sends 1 safe 'off' and suppresses errors once closed
    const held = createMomentary(front, 'Cab.cab.horn', { onError: (e) => errors.push(e) });
    held.press();
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();
    held.close();
    held.close(); // idempotent: still only 1 off
    const closeOff = http.expectOne('api/write');
    expect(closeOff.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    closeOff.fail(HttpError.noAnswer('POST', 'api/write', 5000));
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toHaveLength(0);
    expect(held.state.get().problem).toBeNull();

    // 3. In-flight 'on' close: keeps desired='off' without bumping runGeneration, sends 'off' serially after 'on' settles
    const midFlight = createMomentary(front, 'Cab.cab.horn', { onError: (e) => errors.push(e) });
    midFlight.press();
    const midFlightOn = http.expectOne('api/write');
    midFlight.close();
    http.expectNone('api/write'); // still waiting for 'on' to settle
    midFlightOn.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();
    const serializedOff = http.expectOne('api/write');
    expect(serializedOff.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    serializedOff.flush({ run_id: '1', operation: 3 });
    await Promise.resolve();
    await Promise.resolve();
    expect(midFlight.state.get().writing).toBe(false);

    // 4. Offline close: clears needsReconnectRelease so reconnect sends nothing
    const offlineCtrl = createMomentary(front, 'Cab.cab.horn');
    offlineCtrl.press();
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    await Promise.resolve();
    await Promise.resolve();
    sockets.last().close();
    offlineCtrl.close();
    await vi.advanceTimersByTimeAsync(2000);
    sockets.last().open();
    deliver.reset();
    await deliver(hello(1), synced(1));
    http.expectNone('api/write');
  });

  it('guards throwing onError callbacks via clientErrorSink and skips futile off after refused on', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn', {
      onError: () => {
        throw new Error('onError boom');
      },
    });

    ctrl.press();
    ctrl.release(); // desired = 'off' while 'on' is in-flight
    http
      .expectOne('api/write')
      .flush(
        { error: { code: 'write-busy', message: 'busy', detail: null } },
        { status: 409, statusText: 'Conflict' },
      );
    await Promise.resolve();
    await Promise.resolve();

    // onError throw was caught and routed to clientErrorSink
    expect(sinkErrors).toHaveLength(1);
    expect((sinkErrors[0] as Error).message).toBe('onError boom');
    // Because 'on' was cleanly refused (outcome: 'refused'), no futile 'off' was sent
    http.expectNone('api/write');
    ctrl.close();
  });

  it('disables read-only variables with view.why reason and ignores press', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.speed');
    expect(ctrl.state.get()).toMatchObject({
      enabled: false,
      pressed: false,
      reason: { code: 'read-only' },
    });
    ctrl.press();
    http.expectNone('api/write');
    ctrl.close();
  });

  it('never injects a spurious off into Run 2 when closed while Run 1 on is in-flight (reject or late resolve)', async () => {
    await deliver(hello(1), synced(1));

    // Subcase A: Run 1 'on' rejects via failForRunSwitch when Run 2 starts after close()
    const ctrlA = createMomentary(front, 'Cab.cab.horn');
    ctrlA.press();
    http.expectOne('api/write'); // leave Run 1 'on' pending when close() runs
    ctrlA.close();
    expect(ctrlA.state.get().writing).toBe(true);

    // Switch to Run 2 -> WriteTracker fails Run 1's in-flight write with no-answer (outcome: 'unknown')
    await deliver(hello(2), synced(2));
    await Promise.resolve();
    await Promise.resolve();

    http.expectNone('api/write');
    expect(ctrlA.state.get().writing).toBe(false);

    // Subcase B: Run 1 'on' resolves late after Run 2 has already become active
    const binder = clientVariableBinder(getLowClient(front))!;
    let resolveLateOn!: () => void;
    const origEnqueue = binder.enqueueExplicit.bind(binder);
    const enqueueSpy = vi.spyOn(binder, 'enqueueExplicit').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateOn = () =>
            resolve({
              run_id: '2',
              seq: 99,
              applied: () => Promise.reject(new Error('unused')),
            });
        }),
    );

    const ctrlB = createMomentary(front, 'Cab.cab.horn');
    ctrlB.press();
    ctrlB.close();
    expect(ctrlB.state.get().writing).toBe(true);

    // Switch to Run 3 before Run 2's 'on' resolves
    await deliver(hello(3), synced(3));
    resolveLateOn();
    await Promise.resolve();
    await Promise.resolve();

    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    http.expectNone('api/write');
    expect(ctrlB.state.get().writing).toBe(false);
    enqueueSpy.mockImplementation(origEnqueue);
    enqueueSpy.mockRestore();
  });

  it('does not misfire compensating off when an earlier front.status subscriber calls press() on reconnect', async () => {
    await deliver(hello(1), synced(1));
    let onReconnect: (() => void) | null = null;

    // Register a front.status subscriber BEFORE createMomentary
    const stopEarly = front.status.subscribe((s) => {
      if (onReconnect && s.link === 'online') {
        const fn = onReconnect;
        onReconnect = null;
        fn();
      }
    });

    const ctrl = createMomentary(front, 'Cab.cab.horn');
    ctrl.press();
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    // Go offline and release -> arms reconnect release
    sockets.last().close();
    ctrl.release();
    http.expectNone('api/write');

    // Reconnect same run: early subscriber re-presses before createMomentary's own status listener runs
    onReconnect = () => ctrl.press('reconnect-hold');
    await vi.advanceTimersByTimeAsync(2000);
    sockets.last().open();
    deliver.reset();
    await deliver(hello(1), synced(1));

    // Early subscriber re-press sends 'on' (zero compensating 'off' writes); control stays pressed
    const reconnectOn = http.expectOne('api/write');
    expect(reconnectOn.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': true } } });
    reconnectOn.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get().pressed).toBe(true);

    stopEarly();
    ctrl.close();
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await Promise.resolve();
  });

  it('avoids spurious writing: false -> true -> false emissions on redundant press/release', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const emissions: { pressed: boolean; writing: boolean }[] = [];
    const stop = ctrl.state.subscribe((s) =>
      emissions.push({ pressed: s.pressed, writing: s.writing }),
    );

    // 1. First press -> settles -> adding second source emits nothing
    ctrl.press('a');
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();
    emissions.length = 0;

    ctrl.press('b');
    expect(emissions).toEqual([]);
    http.expectNone('api/write');

    // Release normally
    ctrl.releaseAll();
    http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();

    // 2. Refused 'on' -> release emits pressed:false without any transient writing:true
    ctrl.press('a');
    http
      .expectOne('api/write')
      .flush(
        { error: { code: 'write-busy', message: 'busy', detail: null } },
        { status: 409, statusText: 'Conflict' },
      );
    await Promise.resolve();
    await Promise.resolve();
    emissions.length = 0;

    ctrl.release('a');
    expect(emissions).toEqual([{ pressed: false, writing: false }]);
    http.expectNone('api/write');

    // 3. Release while offline -> zero transient writing:true emissions
    ctrl.press('a');
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await Promise.resolve();
    await Promise.resolve();
    sockets.last().close();
    emissions.length = 0;

    ctrl.release('a');
    expect(emissions).toEqual([]);
    http.expectNone('api/write');

    stop();
    ctrl.close();
  });

  describe('PR3a U2 momentary hardening', () => {
    it('rejects removed releaseOnReconnect option with unknown-field', async () => {
      await deliver(hello(1), synced(1));
      expect(() =>
        createMomentary(front, 'Cab.cab.horn', { releaseOnReconnect: true } as never),
      ).toThrowError(ActionError);
      try {
        createMomentary(front, 'Cab.cab.horn', { releaseOnReconnect: false } as never);
      } catch (err) {
        expect(err).toMatchObject({ code: 'unknown-field', outcome: 'refused' });
      }
    });

    it('U2: records final release once, refuses re-press while OFF is pending or in flight, and guarantees ON -> OFF ordering', async () => {
      await deliver(hello(1), synced(1));
      const ctrl = createMomentary(front, 'Cab.cab.horn');

      // Press -> ON in flight -> release records pendingOff once -> re-press is refused!
      ctrl.press('p1');
      const onReq = http.expectOne('api/write');
      expect(onReq.request.body).toMatchObject({
        run_id: '1',
        instance: 'x',
        writes: { Cab: { 'cab.horn': true } },
      });
      ctrl.release('p1');
      ctrl.press('p2'); // MUST be refused while pendingOff is set!
      expect(ctrl.state.get().pressed).toBe(false);

      // ON settles -> OFF MUST be sent (never skipped!)
      onReq.flush({ run_id: '1', operation: 1 });
      await Promise.resolve();
      await Promise.resolve();

      const offReq = http.expectOne('api/write');
      expect(offReq.request.body).toMatchObject({
        run_id: '1',
        instance: 'x',
        writes: { Cab: { 'cab.horn': false } },
      });

      // While OFF is in flight -> re-press MUST be refused!
      ctrl.press('p3');
      expect(ctrl.state.get().pressed).toBe(false);

      offReq.flush({ run_id: '1', operation: 2 });
      await Promise.resolve();
      await Promise.resolve();
      http.expectNone('api/write');
      expect(ctrl.state.get()).toMatchObject({
        pressed: false,
        writing: false,
        release_unconfirmed: false,
      });

      // After OFF is accepted -> re-press is allowed again
      ctrl.press('p4');
      const onReq2 = http.expectOne('api/write');
      expect(onReq2.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': true } } });
      onReq2.flush({ run_id: '1', operation: 3 });
      await Promise.resolve();
      await Promise.resolve();
      ctrl.close();
      http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    });

    it('U2: abolishes reconnect & post-unknown-ON compensating OFF auto-sends and exposes release_unconfirmed', async () => {
      await deliver(hello(1), synced(1));
      const ctrl = createMomentary(front, 'Cab.cab.horn');
      expect((ctrl.state.get() as { release_unconfirmed?: boolean }).release_unconfirmed).toBe(
        false,
      );

      // 1) Disconnect while held -> release_unconfirmed = true, 0 compensating OFFs on same-run reconnect
      ctrl.press();
      http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
      await Promise.resolve();
      await Promise.resolve();

      sockets.last().close();
      ctrl.release();
      expect((ctrl.state.get() as { release_unconfirmed?: boolean }).release_unconfirmed).toBe(
        true,
      );

      await vi.advanceTimersByTimeAsync(2000);
      sockets.last().open();
      deliver.reset();
      await deliver(hello(1), synced(1));
      http.expectNone('api/write');
      expect((ctrl.state.get() as { release_unconfirmed?: boolean }).release_unconfirmed).toBe(
        true,
      );

      // Next normal press -> release OFF confirmation clears release_unconfirmed back to false
      ctrl.press();
      http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
      await Promise.resolve();
      await Promise.resolve();
      ctrl.release();
      http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
      await Promise.resolve();
      await Promise.resolve();
      expect((ctrl.state.get() as { release_unconfirmed?: boolean }).release_unconfirmed).toBe(
        false,
      );

      // 2) ON fails with outcome 'unknown' after release -> 0 compensating OFFs, release_unconfirmed = true
      ctrl.press();
      const unkOn = http.expectOne('api/write');
      ctrl.release();
      unkOn.fail(HttpError.noAnswer('POST', 'api/write', 5000));
      await Promise.resolve();
      await Promise.resolve();
      http.expectNone('api/write');
      expect((ctrl.state.get() as { release_unconfirmed?: boolean }).release_unconfirmed).toBe(
        true,
      );

      // Run switch clears release_unconfirmed
      await deliver(hello(2), synced(2));
      expect((ctrl.state.get() as { release_unconfirmed?: boolean }).release_unconfirmed).toBe(
        false,
      );
      ctrl.close();
    });

    it('U2: fireKeepaliveOff enforces target match, open+ready link, and compound exclusion', async () => {
      await deliver(hello(1), synced(1));
      const ctrl = createMomentary(front, 'Cab.cab.horn');

      // Press and confirm ON
      ctrl.press();
      http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
      await Promise.resolve();
      await Promise.resolve();

      // Offline -> keepalive OFF emits 0 HTTP POSTs
      sockets.last().close();
      ctrl.releaseAll({ keepalive: true });
      http.expectNone('api/write');

      // Reconnect, press again, then compound step active -> keepalive OFF emits 0 HTTP POSTs
      await vi.advanceTimersByTimeAsync(2000);
      sockets.last().open();
      deliver.reset();
      await deliver(hello(1), synced(1));

      ctrl.press();
      http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
      await Promise.resolve();
      await Promise.resolve();

      const binder = clientVariableBinder(getLowClient(front));
      expect(binder).toBeDefined();
      const tok = binder!.beginCompoundStep();
      expect(tok).not.toBeNull();
      ctrl.releaseAll({ keepalive: true });
      http.expectNone('api/write');
      binder!.endCompoundStep(tok!);
      ctrl.close();
    });
  });
});

describe('bindMomentary (Node-safe EventTarget tests)', () => {
  let http: FakeHttp;
  let sockets: FakeWebSockets;
  let front: Front;
  let deliver: StreamDeliver;

  beforeEach(() => {
    vi.useFakeTimers();
    http = new FakeHttp();
    sockets = new FakeWebSockets();
    front = createFrontWithTransport({
      baseUrl: 'http://localhost:8080',
      autoConnect: false,
      http: http.transport,
      socket: sockets.factory,
      onError: (error) => {
        throw error;
      },
    });
    getLowClient(front).connect();
    sockets.last().open();
    deliver = createStreamDeliver(() => sockets.last());
  });

  afterEach(() => {
    front.close();
    vi.useRealTimers();
  });

  it('validates arguments and options synchronously', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const el = new MockElement() as unknown as HTMLElement;

    expectActionError(() => bindMomentary(null as never, el), 'invalid-argument');
    expectActionError(() => bindMomentary(ctrl, null as never), 'invalid-argument');
    expectActionError(() => bindMomentary(ctrl, el, null as never), 'invalid-argument');
    expectActionError(() => bindMomentary(ctrl, el, [] as never), 'invalid-argument');
    expectActionError(() => bindMomentary(ctrl, el, new Date() as never), 'invalid-argument');
    expectActionError(() => bindMomentary(ctrl, el, { extra: true } as never), 'unknown-field');
    expectActionError(() => bindMomentary(ctrl, el, { activeClass: '' }), 'invalid-argument');
    expectActionError(() => bindMomentary(ctrl, el, { activeClass: 'a b' }), 'invalid-argument');
    expectActionError(
      () => bindMomentary(ctrl, el, { activeClass: 123 as never }),
      'invalid-argument',
    );
    expectActionError(
      () => bindMomentary(ctrl, el, { syncDisabled: 'yes' as never }),
      'invalid-argument',
    );
    expectActionError(
      () => bindMomentary(ctrl, el, { releaseOnPageExit: 0 as never }),
      'invalid-argument',
    );
    expectActionError(
      () => bindMomentary(ctrl, el, { pointerCapture: 'no' as never }),
      'invalid-argument',
    );
    expectActionError(() => bindMomentary(ctrl, el, { keys: 'KeyA' as never }), 'invalid-argument');
    expectActionError(() => bindMomentary(ctrl, el, { keys: [''] }), 'invalid-argument');
    expectActionError(
      () => bindMomentary(ctrl, el, { keyTarget: {} as never }),
      'invalid-argument',
    );
    expectActionError(
      () => bindMomentary(ctrl, el, { shouldHandleKey: true as never }),
      'invalid-argument',
    );

    ctrl.close();
  });

  it('wires pointer, keyboard, page-exit, DOM sync, and idempotent unbind without closing control', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const closeSpy = vi.spyOn(ctrl, 'close');
    const win = new MockWindow();
    const doc = new MockDocument(win);
    const el = new MockElement(doc);

    const unbind = bindMomentary(ctrl, el as unknown as HTMLElement, {
      keys: ['KeyA'],
      keyTarget: win,
    });

    expect(el.disabled).toBe(false);
    expect(el.classList.contains('active')).toBe(false);

    // Right-click ignored
    el.dispatchEvent(mockPointerEvent('pointerdown', { pointerId: 1, button: 2 }));
    http.expectNone('api/write');
    expect(el.classList.contains('active')).toBe(false);

    // Left-click presses + captures pointer
    el.dispatchEvent(mockPointerEvent('pointerdown', { pointerId: 1, button: 0 }));
    expect(el.captured.has(1)).toBe(true);
    expect(el.classList.contains('active')).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    // Key repeat ignored; focused INPUT ignored; normal KeyA joins refcount
    win.dispatchEvent(mockKeyEvent('keydown', { code: 'KeyA', repeat: true }));
    win.dispatchEvent(mockKeyEvent('keydown', { code: 'KeyA', target: { tagName: 'INPUT' } }));
    win.dispatchEvent(mockKeyEvent('keydown', { code: 'KeyA', ctrlKey: true }));
    win.dispatchEvent(mockKeyEvent('keydown', { code: 'KeyA' }));

    // Pointerup while KeyA is still held -> stays active, no off sent
    el.dispatchEvent(mockPointerEvent('pointerup', { pointerId: 1 }));
    expect(el.captured.has(1)).toBe(false);
    expect(el.classList.contains('active')).toBe(true);
    http.expectNone('api/write');

    // visibilitychange -> hidden triggers releaseAll
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(el.classList.contains('active')).toBe(false);
    const visOff = http.expectOne('api/write');
    expect(visOff.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    visOff.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();

    // pagehide sends keepalive: true
    el.dispatchEvent(mockPointerEvent('pointerdown', { pointerId: 2, button: 0 }));
    const onReq = http.expectOne('api/write');
    win.dispatchEvent(new Event('pagehide'));
    const keepaliveOff = http.expectOne('api/write');
    expect(keepaliveOff.request.keepalive).toBe(true);
    onReq.flush({ run_id: '1', operation: 3 });
    keepaliveOff.flush({ run_id: '1', operation: 4 });
    await Promise.resolve();
    await Promise.resolve();

    // unbind releases only this binder's held source, never another source or control.close()
    ctrl.press('external');
    http.expectOne('api/write').flush({ run_id: '1', operation: 5 });
    await Promise.resolve();
    await Promise.resolve();
    el.dispatchEvent(mockPointerEvent('pointerdown', { pointerId: 3, button: 0 }));
    expect(el.classList.contains('active')).toBe(true);

    unbind();
    unbind(); // idempotent
    expect(closeSpy).not.toHaveBeenCalled();
    expect(el.classList.contains('active')).toBe(false);
    // 'external' is still holding -> no 'off' sent!
    http.expectNone('api/write');
    expect(ctrl.state.get().pressed).toBe(true);

    // Post-unbind events are ignored
    win.dispatchEvent(new Event('blur'));
    http.expectNone('api/write');
    expect(ctrl.state.get().pressed).toBe(true);

    ctrl.release('external');
    http.expectOne('api/write').flush({ run_id: '1', operation: 6 });
    await Promise.resolve();
    ctrl.close();
  });

  it('unbind releases control when this binder held the only active source', async () => {
    await deliver(hello(1), synced(1));
    const ctrl: MomentaryControl = createMomentary(front, 'Cab.cab.horn');
    const win = new MockWindow();
    const doc = new MockDocument(win);
    const el = new MockElement(doc);

    const unbind = bindMomentary(ctrl, el as unknown as HTMLElement, {
      keys: ['KeyA'],
      keyTarget: win,
    });
    win.dispatchEvent(mockKeyEvent('keydown', { code: 'KeyA' }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    unbind();
    const offReq = http.expectOne('api/write');
    expect(offReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    offReq.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    ctrl.close();
  });

  it('does not dispatch a non-keepalive release if releasePointerCapture fires lostpointercapture synchronously during pagehide', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const win = new MockWindow();
    const doc = new MockDocument(win);
    const el = new MockElement(doc);
    el.releasePointerCapture = (id: number) => {
      if (el.captured.delete(id)) {
        el.dispatchEvent(mockPointerEvent('lostpointercapture', { pointerId: id }));
      }
    };

    const unbind = bindMomentary(ctrl, el as unknown as HTMLElement);
    el.dispatchEvent(mockPointerEvent('pointerdown', { pointerId: 1, button: 0 }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    // pagehide triggers clearLocalTracking -> releasePointerCapture -> synchronous lostpointercapture
    win.dispatchEvent(new Event('pagehide'));
    // Must send ONLY ONE write, and it must have keepalive: true
    expect(http.requests).toHaveLength(1);
    const req = http.expectOne('api/write');
    expect(req.request.keepalive).toBe(true);
    expect(req.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    req.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();

    unbind();
    ctrl.close();
  });

  it('isolates source tokens across multiple bindMomentary binders sharing one MomentaryControl', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');
    const win = new MockWindow();
    const doc = new MockDocument(win);
    const keyTargetA = new EventTarget();
    const keyTargetB = new EventTarget();
    const elA = new MockElement(doc);
    const elB = new MockElement(doc);

    const unbindA = bindMomentary(ctrl, elA as unknown as HTMLElement, {
      keys: ['Space'],
      keyTarget: keyTargetA,
    });
    const unbindB = bindMomentary(ctrl, elB as unknown as HTMLElement, {
      keys: ['Space'],
      keyTarget: keyTargetB,
    });

    // Both binders press overlapping key 'Space' and overlapping pointerId 1
    keyTargetA.dispatchEvent(mockKeyEvent('keydown', { code: 'Space' }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    keyTargetB.dispatchEvent(mockKeyEvent('keydown', { code: 'Space' }));
    elA.dispatchEvent(mockPointerEvent('pointerdown', { pointerId: 1, button: 0 }));
    elB.dispatchEvent(mockPointerEvent('pointerdown', { pointerId: 1, button: 0 }));
    http.expectNone('api/write');

    // Unbinding binder A releases only binder A's tokens; binder B still holds the control
    unbindA();
    http.expectNone('api/write');
    expect(ctrl.state.get().pressed).toBe(true);

    // Releasing Space on binder B still keeps binder B's pointer 1 held
    keyTargetB.dispatchEvent(mockKeyEvent('keyup', { code: 'Space' }));
    http.expectNone('api/write');
    expect(ctrl.state.get().pressed).toBe(true);

    // Releasing pointer 1 on binder B sends the single 'off'
    elB.dispatchEvent(mockPointerEvent('pointerup', { pointerId: 1 }));
    const offReq = http.expectOne('api/write');
    expect(offReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
    offReq.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();

    unbindB();
    ctrl.close();
  });

  it('C3A-B3: sets release_unconfirmed with 0 compensating OFFs when ON fails unknown while held and user subsequently releases or disables', async () => {
    await deliver(hello(1), synced(1));

    // Case 1: release(source) after unknown ON while held
    {
      const ctrl = createMomentary(front, 'Cab.cab.horn');
      ctrl.press('mouse');
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'internal', message: 'boom' } },
          { status: 500, statusText: 'Internal Server Error' },
        );
      await Promise.resolve();
      await Promise.resolve();
      expect(ctrl.state.get().pressed).toBe(true);

      ctrl.release('mouse');
      http.expectNone('api/write');
      expect(ctrl.state.get().pressed).toBe(false);
      expect(ctrl.state.get().release_unconfirmed).toBe(true);
      ctrl.close();
    }

    // Case 2: releaseAll() after unknown ON while held
    {
      const ctrl = createMomentary(front, 'Cab.cab.horn');
      ctrl.press('mouse');
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'internal', message: 'boom' } },
          { status: 500, statusText: 'Internal Server Error' },
        );
      await Promise.resolve();
      await Promise.resolve();

      ctrl.releaseAll();
      http.expectNone('api/write');
      expect(ctrl.state.get().pressed).toBe(false);
      expect(ctrl.state.get().release_unconfirmed).toBe(true);
      ctrl.close();
    }

    // Case 3: releaseAll({ keepalive: true }) after unknown ON while held sends 0 compensating keepalive OFFs
    {
      const ctrl = createMomentary(front, 'Cab.cab.horn');
      ctrl.press('mouse');
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'internal', message: 'boom' } },
          { status: 500, statusText: 'Internal Server Error' },
        );
      await Promise.resolve();
      await Promise.resolve();

      ctrl.releaseAll({ keepalive: true });
      http.expectNone('api/write');
      expect(ctrl.state.get().pressed).toBe(false);
      expect(ctrl.state.get().release_unconfirmed).toBe(true);
      ctrl.close();
    }

    // Case 4: lifecycle disable (offline) while held after unknown ON sets release_unconfirmed with 0 OFFs
    {
      const ctrl = createMomentary(front, 'Cab.cab.horn');
      ctrl.press('mouse');
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'internal', message: 'boom' } },
          { status: 500, statusText: 'Internal Server Error' },
        );
      await Promise.resolve();
      await Promise.resolve();

      sockets.last().close(1006, 'drop');
      await Promise.resolve();
      http.expectNone('api/write');
      expect(ctrl.state.get().pressed).toBe(false);
      expect(ctrl.state.get().release_unconfirmed).toBe(true);
      ctrl.close();
    }
  });

  it('C3A-R2-6: prevents keepalive OFF after refused ON, preserves unknownOnActive across refused retry press, and handles close() while !canOff', async () => {
    await deliver(hello(1), synced(1));
    const binder = clientVariableBinder(getLowClient(front))!;

    // 1) Refused ON (409) while held -> releaseAll({ keepalive: true }) & release(source, { keepalive: true }) send 0 OFFs and keep release_unconfirmed: false
    {
      const ctrl = createMomentary(front, 'Cab.cab.horn');
      ctrl.press('mouse');
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'write-in-progress', message: 'busy' } },
          { status: 409, statusText: 'Conflict' },
        );
      await Promise.resolve();
      await Promise.resolve();
      expect(ctrl.state.get().pressed).toBe(true);
      expect(ctrl.state.get().release_unconfirmed).toBe(false);

      ctrl.releaseAll({ keepalive: true });
      await Promise.resolve();
      http.expectNone('api/write');
      expect(ctrl.state.get().pressed).toBe(false);
      expect(ctrl.state.get().release_unconfirmed).toBe(false);

      // Same for release('mouse', { keepalive: true }) (and when !canKeepalive due to compound step)
      ctrl.press('mouse');
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'write-in-progress', message: 'busy' } },
          { status: 409, statusText: 'Conflict' },
        );
      await Promise.resolve();
      await Promise.resolve();
      const tok = binder.beginCompoundStep();
      expect(tok).not.toBeNull();
      ctrl.release('mouse', { keepalive: true });
      binder.endCompoundStep(tok!);
      http.expectNone('api/write');
      expect(ctrl.state.get().release_unconfirmed).toBe(false);
      ctrl.close();
    }

    // 2) Unknown ON (500) while held -> multi-source press('key') OR repeat press('mouse') refused (409) -> release preserves release_unconfirmed: true (0 OFF)
    for (const secondSource of ['key', 'mouse'] as const) {
      const ctrl = createMomentary(front, 'Cab.cab.horn');
      ctrl.press('mouse');
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'internal', message: 'boom' } },
          { status: 500, statusText: 'Internal Server Error' },
        );
      await Promise.resolve();
      await Promise.resolve();

      ctrl.press(secondSource);
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'write-in-progress', message: 'busy' } },
          { status: 409, statusText: 'Conflict' },
        );
      await Promise.resolve();
      await Promise.resolve();

      ctrl.release('mouse');
      if (secondSource !== 'mouse') ctrl.release(secondSource);
      await Promise.resolve();
      http.expectNone('api/write');
      expect(ctrl.state.get().pressed).toBe(false);
      expect(ctrl.state.get().release_unconfirmed).toBe(true);
      ctrl.close();
    }

    // 3) close() while inFlightTarget === 'on' and !canOff, and close() while heldOnConfirmed && !canOff (before any syncLifecycle ran!)
    {
      const ctrl = createMomentary(front, 'Cab.cab.horn');
      ctrl.press('mouse');
      const onReq = http.expectOne('api/write');

      // Block writes without firing syncLifecycle first so close() itself sees inFlightTarget === 'on' && !canSendOffNow()
      const blockSpy = vi.spyOn(binder, 'block').mockReturnValue('step-in-progress');
      ctrl.close();
      onReq.flush({ run_id: '1', operation: 10 });
      await Promise.resolve();
      await Promise.resolve();
      blockSpy.mockRestore();
      http.expectNone('api/write');
      expect(ctrl.state.get().release_unconfirmed).toBe(true);

      const ctrl2 = createMomentary(front, 'Cab.cab.horn');
      ctrl2.press('mouse');
      http.expectOne('api/write').flush({ run_id: '1', operation: 11 });
      await Promise.resolve();
      await Promise.resolve();

      // Block writes without firing syncLifecycle first so close() itself sees heldOnConfirmed && !canSendOffNow()
      const blockSpy2 = vi.spyOn(binder, 'block').mockReturnValue('step-in-progress');
      ctrl2.close();
      blockSpy2.mockRestore();
      http.expectNone('api/write');
      expect(ctrl2.state.get().release_unconfirmed).toBe(true);
    }

    // 4) Unknown ON (500) while held -> retry press('key') succeeds (200) -> release sends 1 confirming OFF and clears release_unconfirmed
    {
      const ctrl3 = createMomentary(front, 'Cab.cab.horn');
      ctrl3.press('mouse');
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'internal', message: 'boom' } },
          { status: 500, statusText: 'Internal Server Error' },
        );
      await Promise.resolve();
      await Promise.resolve();

      ctrl3.press('key');
      http.expectOne('api/write').flush({ run_id: '1', operation: 12 });
      await Promise.resolve();
      await Promise.resolve();

      ctrl3.release('mouse');
      ctrl3.release('key');
      const offReq = http.expectOne('api/write');
      expect(offReq.request.body).toMatchObject({ writes: { Cab: { 'cab.horn': false } } });
      offReq.flush({ run_id: '1', operation: 13 });
      await Promise.resolve();
      await Promise.resolve();
      expect(ctrl3.state.get().release_unconfirmed).toBe(false);
      ctrl3.close();
    }
  });

  it('ignores stale same-run keepalive OFF settlement after a newer press/release failure while preserving normal keepalive and OFF recovery', async () => {
    await deliver(hello(1), synced(1));
    const ctrl = createMomentary(front, 'Cab.cab.horn');

    // 1. Normal keepalive OFF without any intervening press confirms and clears release_unconfirmed.
    ctrl.press('p1');
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await Promise.resolve();
    await Promise.resolve();

    ctrl.releaseAll({ keepalive: true });
    const normalKeepalive = http.expectOne('api/write');
    expect(normalKeepalive.request.keepalive).toBe(true);
    expect(ctrl.state.get().release_unconfirmed).toBe(true);
    normalKeepalive.flush({ run_id: '1', operation: 2 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get().release_unconfirmed).toBe(false);

    // 2. Stale keepalive OFF resolving 200 after a newer same-run release failed 409 must NOT clear release_unconfirmed.
    ctrl.press('p2');
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await Promise.resolve();
    await Promise.resolve();

    ctrl.releaseAll({ keepalive: true });
    const staleKeepalive = http.expectOne('api/write');
    expect(staleKeepalive.request.keepalive).toBe(true);
    expect(ctrl.state.get().release_unconfirmed).toBe(true);

    ctrl.press('p3');
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    await Promise.resolve();
    await Promise.resolve();

    ctrl.release('p3');
    http
      .expectOne('api/write')
      .flush({ error: 'rejected' }, { status: 409, statusText: 'Conflict' });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get().release_unconfirmed).toBe(true);

    staleKeepalive.flush({ run_id: '1', operation: 5 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get().release_unconfirmed).toBe(true);

    // 3. Adjacent path: newer same-run press with unknown ON (500) -> release -> earlier keepalive OFF 200 still ignored.
    ctrl.press('p4');
    http.expectOne('api/write').flush({ run_id: '1', operation: 6 });
    await Promise.resolve();
    await Promise.resolve();
    ctrl.releaseAll({ keepalive: true });
    const staleKeepalive2 = http.expectOne('api/write');
    expect(staleKeepalive2.request.keepalive).toBe(true);

    ctrl.press('p5');
    http
      .expectOne('api/write')
      .flush(
        { error: { code: 'internal', message: 'boom' } },
        { status: 500, statusText: 'Internal Server Error' },
      );
    await Promise.resolve();
    await Promise.resolve();
    ctrl.release('p5');
    expect(ctrl.state.get().release_unconfirmed).toBe(true);

    staleKeepalive2.flush({ run_id: '1', operation: 7 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get().release_unconfirmed).toBe(true);

    // 4. Subsequent normal press + release OFF 200 clears release_unconfirmed cleanly.
    ctrl.press('p6');
    http.expectOne('api/write').flush({ run_id: '1', operation: 8 });
    await Promise.resolve();
    await Promise.resolve();
    ctrl.release('p6');
    http.expectOne('api/write').flush({ run_id: '1', operation: 9 });
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.state.get().release_unconfirmed).toBe(false);

    ctrl.close();
  });
});
