import { createFrontWithTransport } from './front';
import { getLowClient } from './front-low';
import { ActionError } from './index';
import { createVariableEditor } from './ui';
import type { Front } from './index';
import { WATCH_PERIOD_MS_MAX, WATCH_PERIOD_MS_MIN } from './variables';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { launcherAllowed, refusal } from './testing/front-harness';
import { buildProtocolExample } from './testing/protocol-fixtures';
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

const BRAKE_SCHEMA = [makeVarDef('enabled', { type: 'bool' })];

interface PeerSpec {
  name: string;
  connected: boolean;
  incarnation?: string;
  connection_id?: number;
  variables?: ReturnType<typeof makeVarDef>[];
}

const runningState = RUNNING_STATE;
const variablesSummary = (state = 'ready', connected = true) =>
  makeVariablesSummary([{ name: 'Engine', connected, variables: SCHEMA }], state);
const peersVariablesSummary = (peers: readonly PeerSpec[], state = 'ready') => ({
  state,
  reason: null,
  initial: { state: 'ready' },
  peers: peers.map((p) => ({
    name: p.name,
    connected: p.connected,
    step0_eligible: true,
    ...(p.incarnation !== undefined ? { incarnation: p.incarnation } : {}),
    ...(p.connection_id !== undefined ? { connection_id: p.connection_id } : {}),
    variables: p.variables ?? (p.name === 'Brake' ? BRAKE_SCHEMA : SCHEMA),
  })),
  peers_omitted: 0,
  variables_omitted: 0,
  operations: [],
  operations_from_seq: 0,
  operations_open_omitted: 0,
});
const hello = (runId = 1, launcherState: object = runningState) =>
  makeVarHello(
    makeVarSession(runId, { launcher_state: launcherState, variables: variablesSummary('ready') }),
  );
const helloPeers = (peers: readonly PeerSpec[], runId = 1) =>
  makeVarHello(
    makeVarSession(runId, {
      launcher_state: runningState,
      variables: peersVariablesSummary(peers),
    }),
  );
const variablesPeers = (peers: readonly PeerSpec[], runId = 1) => ({
  type: 'variables',
  run_id: String(runId),
  variables: peersVariablesSummary(peers),
});
const synced = (runId = 1) => makeSynced(runId);
const values = (sampleMs: number, map: Record<string, number | boolean>, runId = 1) =>
  makeValuesMsg(1, sampleMs, false, { Engine: { sample_ms: sampleMs, values: map } }, runId);
const peerValues = (
  sampleMs: number,
  peerName: string,
  map: Record<string, number | boolean>,
  runId = 1,
) => makeValuesMsg(1, sampleMs, false, { [peerName]: { sample_ms: sampleMs, values: map } }, runId);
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

  it('clears Boolean readback awaiting and its timer on direct peer generation replacement without disconnect', async () => {
    await deliver(
      helloPeers([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 },
      ]),
      synced(1),
    );
    const editor = createVariableEditor(front, 'Brake.enabled', { visible: true });
    await deliver(peerValues(10, 'Brake', { enabled: false }));

    expect(editor.write(true)).toBe(true);
    const req1 = http.expectOne('api/write');
    expect(req1.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
    });
    req1.flush({ run_id: '1', operation: 1 });
    await deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 20 }, 1, 'Brake'));
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: true,
      canWrite: false,
      view: { value: false, write_status: { kind: 'applied' } },
    });

    // Direct generation switch (brk-1 -> brk-2) without an intervening disconnect clears awaiting immediately.
    await deliver(
      variablesPeers([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
      ]),
    );
    expect(editor.state.get()).toMatchObject({
      shown: null,
      waiting: false,
      canWrite: true,
      view: { value: null, write_status: { kind: 'idle' }, problem: null },
    });

    await deliver(peerValues(20, 'Brake', { enabled: false }));
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: false,
      canWrite: true,
      view: { value: false, write_status: { kind: 'idle' }, problem: null },
    });

    // Next write on brk-2 is accepted and its readback timer is unaffected by the cancelled brk-1 timer.
    expect(editor.write(true)).toBe(true);
    const req2 = http.expectOne('api/write');
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req2.flush({ run_id: '1', operation: 2 });
    await deliver(makeOperationMsg(2, 'applied', true, { applied_at_ms: 30 }, 1, 'Brake'));
    await vi.advanceTimersByTimeAsync(200);
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: true,
      canWrite: false,
      view: { value: false, write_status: { kind: 'applied' } },
    });

    await deliver(peerValues(30, 'Brake', { enabled: true }));
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: false,
      canWrite: true,
      view: { value: true, write_status: { kind: 'applied' } },
    });

    editor.close();
  });

  it('clears pending Boolean requested state when old invalid settlement is hidden across direct peer replacement', async () => {
    await deliver(
      helloPeers([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 },
      ]),
      synced(1),
    );
    const editor = createVariableEditor(front, 'Brake.enabled', { visible: true });
    await deliver(peerValues(10, 'Brake', { enabled: false }));

    expect(editor.write(true)).toBe(true);
    const req1 = http.expectOne('api/write');
    expect(req1.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
    });
    req1.flush({ run_id: '1', operation: 1 });

    // Direct generation switch hides the old stale-target invalid settlement on read.
    await deliver(
      variablesPeers([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
      ]),
    );
    await deliver(
      makeOperationMsg(
        1,
        'invalid',
        true,
        { reason: 'target connection changed', applied_writes: 0 },
        1,
        'Brake',
      ),
      peerValues(20, 'Brake', { enabled: false }),
    );
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: false,
      canWrite: true,
      view: { value: false, write_status: { kind: 'idle' }, problem: null },
    });

    // A new-generation false write must not inherit brk-1's leaked requested=true into awaiting.
    const brk2Write = front.variable('Brake.enabled').write(false);
    const req2 = http.expectOne('api/write');
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: false } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req2.flush({ run_id: '1', operation: 2 });
    await deliver(makeOperationMsg(2, 'applied', true, { applied_at_ms: 30 }, 1, 'Brake'));
    await brk2Write;
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: false,
      canWrite: true,
      view: { value: false, write_status: { kind: 'applied' }, problem: null },
    });

    // Next editor write on brk-2 succeeds cleanly.
    expect(editor.write(true)).toBe(true);
    const req3 = http.expectOne('api/write');
    expect(req3.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req3.flush({ run_id: '1', operation: 3 });
    await deliver(makeOperationMsg(3, 'applied', true, { applied_at_ms: 40 }, 1, 'Brake'));
    editor.close();
  });

  it('clears Boolean readback wait when a peer disconnects before reconnecting on a new generation', async () => {
    await deliver(
      helloPeers([{ name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 }]),
      synced(1),
    );
    const editor = createVariableEditor(front, 'Brake.enabled', { visible: true });
    await deliver(peerValues(10, 'Brake', { enabled: false }));

    expect(editor.write(true)).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 20 }, 1, 'Brake'));
    expect(editor.state.get()).toMatchObject({ waiting: true, canWrite: false });

    await deliver(variablesPeers([{ name: 'Brake', connected: false }]));
    expect(editor.state.get()).toMatchObject({ waiting: false, canWrite: false });

    await deliver(
      variablesPeers([{ name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 }]),
      peerValues(20, 'Brake', { enabled: false }),
    );
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: false,
      canWrite: true,
      view: { value: false, write_status: { kind: 'idle' } },
    });

    expect(editor.write(true)).toBe(true);
    const req2 = http.expectOne('api/write');
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req2.flush({ run_id: '1', operation: 2 });
    await deliver(makeOperationMsg(2, 'applied', true, { applied_at_ms: 30 }, 1, 'Brake'));
    editor.close();
  });

  it('preserves Boolean readback and requested state across same-generation reconnects, temporary incarnation omission, and unrelated peer restarts until normal readback arrives', async () => {
    await deliver(
      helloPeers([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 },
      ]),
      synced(1),
    );
    const editor = createVariableEditor(front, 'Brake.enabled', { visible: true });
    await deliver(peerValues(10, 'Brake', { enabled: false }));

    // Case 1: awaiting survives temporary incarnation omission and same-generation connection_id change.
    expect(editor.write(true)).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 20 }, 1, 'Brake'));
    expect(editor.state.get()).toMatchObject({ waiting: true, canWrite: false });

    await deliver(
      variablesPeers([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, connection_id: 2 },
      ]),
    );
    expect(editor.state.get()).toMatchObject({ waiting: true, canWrite: false });

    await deliver(
      variablesPeers([
        { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 5 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 3 },
      ]),
      peerValues(20, 'Brake', { enabled: false }),
    );
    expect(editor.state.get()).toMatchObject({ waiting: true, canWrite: false });

    // Same-generation normal readback clears awaiting before the 500 ms timeout.
    await deliver(peerValues(30, 'Brake', { enabled: true }));
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: false,
      canWrite: true,
      view: { value: true, write_status: { kind: 'applied' } },
    });

    // Case 2: queued requested also survives temporary omission and same-generation connection_id change.
    expect(editor.write(false)).toBe(true);
    const req2 = http.expectOne('api/write');
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: false } },
      targets: { Brake: { incarnation: 'brk-1', connection_id: 3 } },
    });
    req2.flush({ run_id: '1', operation: 2 });

    await deliver(
      variablesPeers([
        { name: 'Engine', connected: true, incarnation: 'eng-2', connection_id: 5 },
        { name: 'Brake', connected: true, connection_id: 3 },
      ]),
    );
    await deliver(
      variablesPeers([
        { name: 'Engine', connected: true, incarnation: 'eng-3', connection_id: 6 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 4 },
      ]),
      makeOperationMsg(2, 'applied', true, { applied_at_ms: 40 }, 1, 'Brake'),
    );
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: true,
      canWrite: false,
      view: { value: true, write_status: { kind: 'applied' } },
    });

    await deliver(peerValues(40, 'Brake', { enabled: false }));
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: false,
      canWrite: true,
      view: { value: false, write_status: { kind: 'applied' } },
    });

    editor.close();
  });

  it('does not reuse a superseded Boolean request when an earlier subscriber writes the same value on direct peer replacement', async () => {
    await deliver(
      helloPeers([{ name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 }]),
      synced(1),
    );

    const earlyWrites: Promise<unknown>[] = [];
    const stopEarly = getLowClient(front).variables.state.subscribe((vars) => {
      const brake = vars.peers.find((p) => p.name === 'Brake');
      if (brake?.incarnation === 'brk-2' && earlyWrites.length === 0) {
        earlyWrites.push(front.variable('Brake.enabled').write(true));
      }
    });

    const editor = createVariableEditor(front, 'Brake.enabled', { visible: true });
    await deliver(peerValues(10, 'Brake', { enabled: false }));

    // Hold old true request pending on brk-1.
    expect(editor.write(true)).toBe(true);
    const req1 = http.expectOne('api/write');
    expect(req1.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
    });
    req1.flush({ run_id: '1', operation: 1 });

    // Direct generation switch triggers the earlier subscriber to write the same value (true) on brk-2
    // before the editor's own subscription runs.
    await deliver(
      variablesPeers([{ name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 }]),
    );
    expect(earlyWrites).toHaveLength(1);
    const req2 = http.expectOne('api/write');
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req2.flush({ run_id: '1', operation: 2 });

    await deliver(
      peerValues(20, 'Brake', { enabled: false }),
      makeOperationMsg(
        1,
        'invalid',
        true,
        { reason: 'target connection changed', applied_writes: 0 },
        1,
        'Brake',
      ),
      makeOperationMsg(2, 'applied', true, { applied_at_ms: 30 }, 1, 'Brake'),
    );
    await earlyWrites[0];

    // Even though brk-2 applied the visually identical value true, brk-1's old requested=true must not be reused.
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: false,
      canWrite: true,
      view: { value: false, write_status: { kind: 'applied' }, problem: null },
    });

    expect(editor.write(false)).toBe(true);
    const req3 = http.expectOne('api/write');
    expect(req3.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: false } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req3.flush({ run_id: '1', operation: 3 });
    await deliver(makeOperationMsg(3, 'applied', true, { applied_at_ms: 40 }, 1, 'Brake'));

    stopEarly();
    editor.close();
  });

  it('accepts an immediate editor.write() from an earlier subscriber on direct peer replacement while old awaiting was active', async () => {
    await deliver(
      helloPeers([{ name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 }]),
      synced(1),
    );

    const earlyResults: boolean[] = [];
    let editorRef: ReturnType<typeof createVariableEditor> | null = null;
    const stopEarly = getLowClient(front).variables.state.subscribe((vars) => {
      const brake = vars.peers.find((p) => p.name === 'Brake');
      if (brake?.incarnation === 'brk-2' && earlyResults.length === 0 && editorRef !== null) {
        earlyResults.push(editorRef.write(true));
      }
    });

    const editor = createVariableEditor(front, 'Brake.enabled', { visible: true });
    editorRef = editor;
    await deliver(peerValues(10, 'Brake', { enabled: false }));

    expect(editor.write(true)).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 20 }, 1, 'Brake'));
    await vi.advanceTimersByTimeAsync(200);
    expect(editor.state.get()).toMatchObject({ waiting: true, canWrite: false });

    // Earlier subscriber invokes editor.write(true) directly on brk-2 before editor's subscription fires.
    await deliver(
      variablesPeers([{ name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 }]),
    );
    expect(earlyResults).toEqual([true]);
    const req2 = http.expectOne('api/write');
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req2.flush({ run_id: '1', operation: 2 });

    await deliver(makeOperationMsg(2, 'applied', true, { applied_at_ms: 30 }, 1, 'Brake'));
    // Past brk-1's original 500 ms deadline, brk-2's fresh readback wait remains active until brk-2 reports true.
    await vi.advanceTimersByTimeAsync(100);
    expect(editor.state.get()).toMatchObject({ waiting: true, canWrite: false });

    await deliver(peerValues(30, 'Brake', { enabled: true }));
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: false,
      canWrite: true,
      view: { value: true, write_status: { kind: 'applied' } },
    });

    stopEarly();
    editor.close();
  });

  it('cancels Boolean readback timer and ignores late notifications after close()', async () => {
    await deliver(
      helloPeers([{ name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 }]),
      synced(1),
    );
    const editor = createVariableEditor(front, 'Brake.enabled', { visible: true });
    await deliver(peerValues(10, 'Brake', { enabled: false }));

    expect(editor.write(true)).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await deliver(makeOperationMsg(1, 'applied', true, { applied_at_ms: 20 }, 1, 'Brake'));
    expect(editor.state.get()).toMatchObject({ waiting: true, canWrite: false });

    const seenAfterClose: unknown[] = [];
    const stop = editor.state.subscribe((s) => seenAfterClose.push(s));
    editor.close();
    const countAtClose = seenAfterClose.length;

    expect(editor.state.get()).toMatchObject({ waiting: false, canWrite: false });
    expect(editor.write(false)).toBe(false);
    http.expectNone('api/write');

    await vi.advanceTimersByTimeAsync(1000);
    await deliver(
      variablesPeers([{ name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 }]),
      peerValues(20, 'Brake', { enabled: true }),
    );
    expect(seenAfterClose).toHaveLength(countAtClose);
    expect(editor.state.get()).toMatchObject({ waiting: false, canWrite: false });

    stop();
  });

  it('defers Boolean terminal status consumption while writeLatest is buffered behind a hidden stale-pin write, avoids false waits on replacement, and prioritizes generation reset', async () => {
    const appAnswer = (buildProtocolExample('app') as { response: unknown }).response;
    http.expectOne('api/app').flush(appAnswer);
    await deliver(
      helloPeers([{ name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 }]),
      synced(1),
    );
    const editor = createVariableEditor(front, 'Brake.enabled', { visible: true });
    await deliver(peerValues(10, 'Brake', { enabled: false }));

    const staleInvalidRecord = (seq: number, reason: string) => ({
      run_id: '1',
      operation: seq,
      all_queued: false,
      operation_record: {
        seq,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason,
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });

    // 1. Prior current-gen applied + hidden stale-pin explicit in flight + editor.write(false):
    //    prior applied must NOT start the 500 ms readback wait before false actually dispatches and applies.
    expect(editor.write(true)).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    await deliver(
      makeOperationMsg(1, 'applied', true, { applied_at_ms: 20 }, 1, 'Brake'),
      peerValues(20, 'Brake', { enabled: true }),
    );
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: false,
      canWrite: true,
      view: { value: true, write_status: { kind: 'applied', seq: 1 } },
    });

    const stale1P = front
      .variable('Brake.enabled')
      .enqueue(true, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    const stale1Req = http.expectOne('api/write');
    expect(editor.state.get()).toMatchObject({ waiting: false, canWrite: true });

    expect(editor.write(false)).toBe(true);
    http.expectNone('api/write');
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: true,
      canWrite: false,
      view: {
        value: true,
        display_value: false,
        pending_value: false,
        write_status: { kind: 'applied', seq: 1 },
      },
    });

    // Past 500 ms while still buffered: must not consume prior applied or expire early.
    await vi.advanceTimersByTimeAsync(600);
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: true,
      canWrite: false,
    });

    stale1Req.flush(staleInvalidRecord(2, 'stale target'));
    expect(await stale1P).toMatchObject({ code: 'invalid', outcome: 'refused' });

    const falseReq = http.expectOne('api/write');
    expect(falseReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: false } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: true,
      canWrite: false,
      view: {
        value: true,
        display_value: false,
        pending_value: null,
      },
    });
    falseReq.flush({ run_id: '1', operation: 3 });
    await deliver(makeOperationMsg(3, 'applied', true, { applied_at_ms: 30 }, 1, 'Brake'));

    // Real applied starts the 500 ms readback wait now.
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: true,
      canWrite: false,
      view: { value: true, write_status: { kind: 'applied', seq: 3 } },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(editor.state.get()).toMatchObject({ waiting: true, canWrite: false });
    await deliver(peerValues(30, 'Brake', { enabled: false }));
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: false,
      canWrite: true,
      view: { value: false, write_status: { kind: 'applied', seq: 3 } },
    });

    // 2. Prior current-gen failure + hidden stale-pin explicit in flight + editor.write(true):
    //    prior failure must NOT wipe requested before true dispatches and applies.
    expect(editor.write(true)).toBe(true);
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    await deliver(
      makeOperationMsg(
        4,
        'rejected',
        true,
        { reason: 'rejected on brk-2', applied_writes: 0 },
        1,
        'Brake',
      ),
    );
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: false,
      canWrite: true,
      view: { value: false, write_status: { kind: 'failed', seq: 4 } },
    });

    const stale2P = front
      .variable('Brake.enabled')
      .enqueue(false, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    const stale2Req = http.expectOne('api/write');

    expect(editor.write(true)).toBe(true);
    http.expectNone('api/write');
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: true,
      canWrite: false,
      view: { value: false, write_status: { kind: 'failed', seq: 4 } },
    });

    stale2Req.flush(staleInvalidRecord(5, 'stale target'));
    expect(await stale2P).toMatchObject({ code: 'invalid', outcome: 'refused' });

    const trueReq = http.expectOne('api/write');
    expect(trueReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    trueReq.flush({ run_id: '1', operation: 6 });
    await deliver(makeOperationMsg(6, 'applied', true, { applied_at_ms: 40 }, 1, 'Brake'));

    // Requested survived prior failure and now enters the 500 ms readback wait.
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: true,
      canWrite: false,
      view: { value: false, write_status: { kind: 'applied', seq: 6 } },
    });
    await deliver(peerValues(40, 'Brake', { enabled: true }));
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: false,
      canWrite: true,
      view: { value: true, write_status: { kind: 'applied', seq: 6 } },
    });

    // 3. Unsent buffered write superseded/removed while prior applied remains:
    //    must NOT start a 500 ms wait from prior applied and must allow an immediate next write.
    const stale3P = front
      .variable('Brake.enabled')
      .enqueue(true, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    const stale3Req = http.expectOne('api/write');

    expect(editor.write(false)).toBe(true);
    http.expectNone('api/write');
    expect(editor.state.get()).toMatchObject({ shown: false, waiting: true, canWrite: false });

    const stale4P = front
      .variable('Brake.enabled')
      .enqueue(true, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    http.expectNone('api/write');

    // Buffered false was replaced and vanished: no false awaiting wait from prior applied seq 6.
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: false,
      canWrite: true,
      view: { value: true, write_status: { kind: 'applied', seq: 6 } },
    });

    // Immediate next editor write succeeds and buffers cleanly behind stale3 and stale4.
    expect(editor.write(false)).toBe(true);
    http.expectNone('api/write');
    expect(editor.state.get()).toMatchObject({ shown: false, waiting: true, canWrite: false });

    stale3Req.flush(staleInvalidRecord(7, 'stale 3'));
    expect(await stale3P).toMatchObject({ code: 'invalid', outcome: 'refused' });
    const stale4Req = http.expectOne('api/write');
    stale4Req.flush(staleInvalidRecord(8, 'stale 4'));
    expect(await stale4P).toMatchObject({ code: 'invalid', outcome: 'refused' });

    const nextFalseReq = http.expectOne('api/write');
    expect(nextFalseReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: false } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    nextFalseReq.flush({ run_id: '1', operation: 9 });
    await deliver(makeOperationMsg(9, 'applied', true, { applied_at_ms: 50 }, 1, 'Brake'));
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: true,
      canWrite: false,
      view: { value: true, write_status: { kind: 'applied', seq: 9 } },
    });
    await deliver(peerValues(50, 'Brake', { enabled: false }));
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: false,
      canWrite: true,
      view: { value: false, write_status: { kind: 'applied', seq: 9 } },
    });

    // 4. Generation replacement while buffered resets with priority over buffered deferral.
    const stale5P = front
      .variable('Brake.enabled')
      .enqueue(false, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    const stale5Req = http.expectOne('api/write');

    expect(editor.write(true)).toBe(true);
    http.expectNone('api/write');
    expect(editor.state.get()).toMatchObject({ shown: true, waiting: true, canWrite: false });

    await deliver(
      variablesPeers([{ name: 'Brake', connected: true, incarnation: 'brk-3', connection_id: 5 }]),
    );
    expect(editor.state.get()).toMatchObject({
      shown: null,
      waiting: false,
      canWrite: true,
      view: { value: null, write_status: { kind: 'idle' }, problem: null },
    });

    stale5Req.flush(staleInvalidRecord(10, 'stale 5'));
    expect(await stale5P).toMatchObject({ code: 'invalid', outcome: 'refused' });
    const supersededBufferedReq = http.expectOne('api/write');
    expect(supersededBufferedReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    supersededBufferedReq.flush(staleInvalidRecord(11, 'superseded brk-2'));

    await deliver(peerValues(60, 'Brake', { enabled: false }));
    expect(editor.write(true)).toBe(true);
    const brk3Req = http.expectOne('api/write');
    expect(brk3Req.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { enabled: true } },
      targets: { Brake: { incarnation: 'brk-3', connection_id: 5 } },
    });
    brk3Req.flush({ run_id: '1', operation: 12 });
    await deliver(makeOperationMsg(12, 'applied', true, { applied_at_ms: 70 }, 1, 'Brake'));
    expect(editor.state.get()).toMatchObject({
      shown: false,
      waiting: true,
      canWrite: false,
      view: { value: false, write_status: { kind: 'applied', seq: 12 } },
    });
    await deliver(peerValues(70, 'Brake', { enabled: true }));
    expect(editor.state.get()).toMatchObject({
      shown: true,
      waiting: false,
      canWrite: true,
      view: { value: true, write_status: { kind: 'applied', seq: 12 } },
    });

    http.verify();
    editor.close();
  });
});
