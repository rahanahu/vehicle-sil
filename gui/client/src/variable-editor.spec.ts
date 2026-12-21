import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { ActionError } from './index';
import { createVariableEditor } from './ui';
import type { Front } from './index';
import { WATCH_PERIOD_MS_MAX, WATCH_PERIOD_MS_MIN } from './variables';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { launcherAllowed, refusal } from './testing/front-harness';
import {
  RUNNING_STATE,
  createStreamDeliver,
  makeOperationMsg,
  makeSynced,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';

const SCHEMA = [
  makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 }),
  makeVarDef('engine.offset', { type: 'real', unit: 'ms' }),
  makeVarDef('engine.count', { type: 'integer', unit: '' }),
  makeVarDef('engine.speed', { type: 'integer', role: 'output', writable: false, unit: 'rpm' }),
  makeVarDef('engine.enabled', { type: 'bool' }),
  makeVarDef('engine.mode', {
    type: 'enum',
    enum: [
      { name: 'off', value: 0 },
      { name: 'on', value: 1 },
    ],
  }),
];

const runningState = RUNNING_STATE;
const variablesSummary = (state = 'ready', connected = true) =>
  makeVariablesSummary([{ name: 'Engine', connected, variables: SCHEMA }], state);
const hello = (runId = 1, launcherState: object = runningState) =>
  makeVarHello(
    makeVarSession(runId, { launcher_state: launcherState, variables: variablesSummary('ready') }),
  );
const synced = (runId = 1) => makeSynced(runId);
const values = (sampleMs: number, map: Record<string, number | boolean>, runId = 1) =>
  makeValuesMsg(1, sampleMs, false, { Engine: { sample_ms: sampleMs, values: map } }, runId);
const operation = (seq: number, state: string, done: boolean, runId = 1) =>
  makeOperationMsg(seq, state, done, { applied_at_ms: state === 'applied' ? 20 : null }, runId);

describe('createVariableEditor', () => {
  let http: FakeHttp;
  let sockets: FakeWebSockets;
  let front: Front;
  let deliver: (...messages: Record<string, unknown>[]) => Promise<void>;

  beforeEach(() => {
    vi.useFakeTimers();
    http = new FakeHttp();
    sockets = new FakeWebSockets();
    front = createFrontWithTransport({
      baseUrl: 'http://localhost:8080',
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

  const sentMessages = () => sockets.last().sent as Record<string, unknown>[];

  const watchMessages = () => sentMessages().filter((m) => m['type'] === 'watch');
  const unwatchMessages = () => sentMessages().filter((m) => m['type'] === 'unwatch');

  it('validates string refs and options cleanly before creating any binding', () => {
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

    expectActionError(() => createVariableEditor(front, 'bad'), 'invalid-argument');
    expectActionError(() => createVariableEditor(front, '.name'), 'invalid-argument');
    expectActionError(() => createVariableEditor(front, 'Engine.'), 'invalid-argument');

    expectActionError(
      () => createVariableEditor(front, 'Engine.engine.demand', null as never),
      'invalid-argument',
    );
    expectActionError(
      () => createVariableEditor(front, 'Engine.engine.demand', [] as never),
      'invalid-argument',
    );
    expectActionError(
      () => createVariableEditor(front, 'Engine.engine.demand', new Date() as never),
      'invalid-argument',
    );
    expectActionError(
      () => createVariableEditor(front, 'Engine.engine.demand', { extra: true } as never),
      'unknown-field',
    );
    expectActionError(
      () => createVariableEditor(front, 'Engine.engine.demand', { visible: 'yes' } as never),
      'invalid-argument',
    );
    expectActionError(
      () =>
        createVariableEditor(front, 'Engine.engine.demand', { periodMs: WATCH_PERIOD_MS_MIN - 1 }),
      'invalid-argument',
    );
    expectActionError(
      () =>
        createVariableEditor(front, 'Engine.engine.demand', { periodMs: WATCH_PERIOD_MS_MAX + 1 }),
      'invalid-argument',
    );
    expectActionError(
      () => createVariableEditor(front, 'Engine.engine.demand', { periodMs: Number.NaN }),
      'invalid-argument',
    );
    expect(watchMessages()).toHaveLength(0);
  });

  it('uses a single binding watch without opening duplicate watches via front.variable().subscribe()', async () => {
    const subscribeSpy = vi.spyOn(front.variable('Engine.engine.demand'), 'subscribe');
    await deliver(hello(1), synced(1));
    const editor = createVariableEditor(front, 'Engine.engine.demand', { periodMs: 200 });
    await Promise.resolve();

    // Hidden by default: no watch opened yet
    expect(subscribeSpy).not.toHaveBeenCalled();
    expect(watchMessages()).toHaveLength(0);
    expect(editor.state.get()).toMatchObject({
      info: { name: 'engine.demand', unit: '%' },
      shown: null,
      canWrite: true,
      view: { value: null, can_write: true },
    });

    // Becoming visible opens exactly ONE watch at the requested periodMs
    editor.setVisible(true);
    await Promise.resolve();
    expect(subscribeSpy).not.toHaveBeenCalled();
    expect(watchMessages()).toEqual([
      {
        type: 'watch',
        id: 1,
        variables: [{ peer: 'Engine', name: 'engine.demand' }],
        period_ms: 200,
      },
    ]);

    // Redundant setVisible(true) does not open another watch
    editor.setVisible(true);
    await Promise.resolve();
    expect(subscribeSpy).not.toHaveBeenCalled();
    expect(watchMessages()).toHaveLength(1);

    await deliver(values(100, { 'engine.demand': 42 }));
    expect(editor.state.get()).toMatchObject({
      shown: 42,
      canWrite: true,
      view: { value: 42, text: '42', sample_ms: 100, condition: { kind: 'live' } },
    });

    // Hiding stops the single watch and clears the displayed reading
    editor.setVisible(false);
    await Promise.resolve();
    expect(unwatchMessages()).toHaveLength(1);
    expect(editor.state.get().view.value).toBeNull();

    editor.close();
  });

  it('supports starting visible immediately with options.visible: true', async () => {
    const subscribeSpy = vi.spyOn(front.variable('Engine.engine.demand'), 'subscribe');
    await deliver(hello(1), synced(1));
    const editor = createVariableEditor(front, 'Engine.engine.demand', {
      visible: true,
      periodMs: WATCH_PERIOD_MS_MIN,
    });
    await Promise.resolve();
    expect(subscribeSpy).not.toHaveBeenCalled();
    expect(watchMessages()).toEqual([
      {
        type: 'watch',
        id: 1,
        variables: [{ peer: 'Engine', name: 'engine.demand' }],
        period_ms: WATCH_PERIOD_MS_MIN,
      },
    ]);

    await deliver(values(50, { 'engine.demand': 75 }));
    expect(editor.state.get()).toMatchObject({
      shown: 75,
      view: { value: 75, sample_ms: 50 },
    });

    editor.close();
    await Promise.resolve();
    expect(unwatchMessages()).toHaveLength(1);
    expect(editor.state.get()).toMatchObject({
      canWrite: false,
      view: { value: null },
    });
  });

  it('keeps view.can_write and view.why accurate when launcher refuses writes and reflects enum/range validation', async () => {
    const blockedState = {
      ...runningState,
      scenario: true,
      allowed: launcherAllowed({
        write: refusal('scenario-running', 'writes are refused while a scenario runs'),
      }),
    };
    await deliver(hello(1, blockedState), synced(1));
    const editor = createVariableEditor(front, 'Engine.engine.mode', { visible: true });

    expect(editor.state.get()).toMatchObject({
      canWrite: false,
      view: {
        can_write: false,
        why: { code: 'scenario-running', message: 'writes are refused while a scenario runs' },
      },
    });
    expect(editor.write('on')).toBe(false);
    http.expectNone('api/write');

    // Allow writes again via hello update
    await deliver(hello(1, runningState), synced(1));
    expect(editor.state.get().canWrite).toBe(true);

    // Invalid enum name is rejected locally via binding.reject()
    expect(editor.write('invalid-mode')).toBe(false);
    http.expectNone('api/write');
    expect(editor.state.get().view.write_status).toMatchObject({ kind: 'invalid' });
    expect(editor.state.get().view.problem).toMatchObject({ code: 'invalid' });

    // Valid enum name succeeds
    expect(editor.write('on')).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await deliver(operation(1, 'applied', true));
    expect(editor.state.get().view.write_status).toMatchObject({ kind: 'applied' });

    editor.close();
  });

  it('clears Boolean readback wait after 500 ms timeout when no matching sample arrives', async () => {
    await deliver(hello(1), synced(1));
    const editor = createVariableEditor(front, 'Engine.engine.enabled', { visible: true });
    await deliver(values(10, { 'engine.enabled': false }));

    expect(editor.write(true)).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    await deliver(operation(2, 'applied', true));
    expect(editor.state.get()).toMatchObject({ waiting: true, canWrite: false });

    await vi.advanceTimersByTimeAsync(500);
    expect(editor.state.get()).toMatchObject({ waiting: false, canWrite: true });

    editor.close();
  });

  it('notifies editor.state subscribers immediately on concurrent front.variable(ref).write() without opening a duplicate watch', async () => {
    await deliver(hello(1), synced(1));
    const editor = createVariableEditor(front, 'Engine.engine.demand', { visible: true });
    await Promise.resolve();
    expect(watchMessages()).toHaveLength(1);

    const seen: { writing: boolean; waiting: boolean; problemCode: string | null }[] = [];
    const stop = editor.state.subscribe((s) =>
      seen.push({
        writing: s.view.writing,
        waiting: s.waiting,
        problemCode: s.view.problem?.code ?? null,
      }),
    );

    const writeP = front
      .variable('Engine.engine.demand')
      .write(40)
      .catch((e: unknown) => e as { code: string });
    expect(seen.at(-1)).toEqual({ writing: true, waiting: true, problemCode: null });

    http
      .expectOne('api/write')
      .flush(
        { error: { code: 'write-busy', message: 'ECU busy', detail: null } },
        { status: 409, statusText: 'Conflict' },
      );
    expect(await writeP).toMatchObject({ code: 'write-busy' });
    expect(seen.at(-1)).toEqual({ writing: false, waiting: false, problemCode: 'write-busy' });
    expect(watchMessages()).toHaveLength(1);

    stop();
    editor.close();
  });

  it('rejects unsafe integers locally on integer variables while allowing safe integers and finite reals', async () => {
    await deliver(hello(1), synced(1));
    const intEditor = createVariableEditor(front, 'Engine.engine.count', { visible: true });
    const realEditor = createVariableEditor(front, 'Engine.engine.offset', { visible: true });

    for (const unsafe of [1e20, Number.MAX_SAFE_INTEGER + 1, -(Number.MAX_SAFE_INTEGER + 1)]) {
      expect(intEditor.write(unsafe)).toBe(false);
      http.expectNone('api/write');
      expect(intEditor.state.get().view.write_status).toMatchObject({ kind: 'invalid' });
    }

    expect(intEditor.write(Number.MAX_SAFE_INTEGER)).toBe(true);
    const safeReq = http.expectOne('api/write');
    expect(safeReq.request.body).toMatchObject({
      writes: { Engine: { 'engine.count': Number.MAX_SAFE_INTEGER } },
    });
    safeReq.flush({ run_id: '1', operation: 10 });
    await deliver(operation(10, 'applied', true));

    expect(realEditor.write(1e20)).toBe(true);
    const realReq = http.expectOne('api/write');
    expect(realReq.request.body).toMatchObject({
      writes: { Engine: { 'engine.offset': 1e20 } },
    });
    realReq.flush({ run_id: '1', operation: 11 });
    await deliver(operation(11, 'applied', true));

    intEditor.close();
    realEditor.close();
  });

  it('B3: reflects write_phase accurately for failed writes (not-applied for late/cancelled(0)/rejected(0) vs unknown for cancelled(null)/cancelled(1)) and recovers on next write', async () => {
    await deliver(hello(1), synced(1));
    const editor = createVariableEditor(front, 'Engine.engine.demand', { visible: true });
    await Promise.resolve();

    const cases: readonly {
      seq: number;
      value: number;
      state: string;
      peerOverrides: Record<string, unknown>;
      expectedPhase: 'not-applied' | 'unknown';
    }[] = [
      {
        seq: 20,
        value: 10,
        state: 'late',
        peerOverrides: { late: true, reason: 'past sim time', applied_writes: 0 },
        expectedPhase: 'not-applied',
      },
      {
        seq: 21,
        value: 20,
        state: 'cancelled',
        peerOverrides: { reason: 'the simulation ended', applied_writes: 0 },
        expectedPhase: 'not-applied',
      },
      {
        seq: 22,
        value: 30,
        state: 'rejected',
        peerOverrides: { reason: 'setter failed', applied_writes: 0 },
        expectedPhase: 'not-applied',
      },
      {
        seq: 23,
        value: 40,
        state: 'cancelled',
        peerOverrides: { reason: 'the simulation ended', applied_writes: null },
        expectedPhase: 'unknown',
      },
      {
        seq: 24,
        value: 50,
        state: 'cancelled',
        peerOverrides: { reason: 'the simulation ended', applied_writes: 1 },
        expectedPhase: 'unknown',
      },
    ];

    for (const tc of cases) {
      expect(editor.write(tc.value)).toBe(true);
      http.expectOne('api/write').flush({ run_id: '1', operation: tc.seq });
      await deliver(makeOperationMsg(tc.seq, tc.state, true, tc.peerOverrides, 1));
      expect(editor.state.get().view.write_status).toMatchObject({
        kind: 'failed',
        phase: tc.expectedPhase,
      });
      expect(editor.state.get().view.write_phase).toBe(tc.expectedPhase);
    }

    // Subsequent legitimate write recovers cleanly to 'applied'.
    expect(editor.write(60)).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 25 });
    await deliver(operation(25, 'applied', true));
    expect(editor.state.get().view.write_phase).toBe('applied');
    expect(editor.state.get().view.write_status).toMatchObject({ kind: 'applied' });

    editor.close();
  });
});
