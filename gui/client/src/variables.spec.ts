import { createClient } from './client';
import { BATCH_MS } from './connection';
import { HttpError } from './http';
import { readServerMessage } from './protocol';
import { isHolding } from './session-state';
import { FakeHttp } from './testing/fake-http';
import { FakeSocket, FakeWebSockets } from './testing/fake-web-socket';
import { alreadyRunning, defaultRuntime, serverAllowed } from './testing/front-harness';
import { WebSocketExample, httpExample, webSocketExamples } from './testing/protocol-examples';
import {
  HOLDING_STATE,
  createStreamDeliver,
  makeOperationMsg,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';
import {
  HISTORY_MAX,
  HISTORY_TOTAL_MAX,
  OPERATIONS_KEPT,
  WriteError,
  pausedSettlementFor,
  readOperation,
  readVariables,
} from './variables';
import { HistoryStore } from './variables-history';
import { WatchRegistry } from './variables-watches';
import { WriteTracker } from './variables-writes';
import { NO_VARIABLES } from './variables-types';

const ENGINE = { peer: 'Engine', name: 'engine.demand' };
const SPEED = { peer: 'Engine', name: 'engine.speed' };

/** A client connected to a fake connection and fake HTTP. */
function setup() {
  const sockets = new FakeWebSockets();
  const http = new FakeHttp();
  const errors: unknown[] = [];
  const client = createClient({
    baseUrl: 'http://127.0.0.1:8765/',
    token: 'secret',
    socket: sockets.factory,
    http: http.transport,
    onError: (error) => errors.push(error),
  });
  client.connect();
  const socket = () => sockets.sockets[sockets.sockets.length - 1];
  socket().open();
  const deliver = createStreamDeliver(socket);
  /** The watch and unwatch the client sent (authentication excluded). */
  const sent = (s: FakeSocket = socket()) =>
    s.sent.filter((m) => (m as { type: string }).type !== 'auth');
  return { client, sockets, socket, http, errors, deliver, sent };
}

const holdingState = { ...HOLDING_STATE, allowed: {} };
const summary = (id: string | number, variables?: unknown) =>
  makeVarSession(id, variables === undefined ? {} : { variables });
const hello = (id: string | number | null, variables?: unknown) =>
  makeVarHello(id === null ? null : summary(id, variables));
const ready = (operations: unknown[] = [], more: object = {}) =>
  makeVariablesSummary(
    [
      {
        name: 'Engine',
        connected: true,
        variables: [makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 })],
      },
    ],
    'ready',
    { operations, ...more },
  );
const listed = (seq: number, state: string, done: boolean) => {
  const sent = operation(seq, state, done);
  return { seq, state: sent.state, done: sent.done, peers: sent.peers };
};
const values = makeValuesMsg;
const engine = (sampleMs: number, demand: unknown, speed?: unknown) => ({
  Engine: {
    sample_ms: sampleMs,
    values: { 'engine.demand': demand, ...(speed === undefined ? {} : { 'engine.speed': speed }) },
  },
});
const operation = (
  seq: number,
  state: string,
  done: boolean,
  peer: object = {},
  session: string | number = '1',
) => makeOperationMsg(seq, state, done, peer as Record<string, unknown>, session);

describe('readOperation', () => {
  it('says which writes took effect, and null for what is absent or not a position', () => {
    const peers = (p: object) =>
      readOperation(operation(3, 'rejected', true, p), '1')?.peers['Engine'];
    expect(peers({ applied_writes: 1, failed_write: 1 })).toMatchObject({
      applied_writes: 1,
      failed_write: 1,
    });
    expect(peers({ applied_writes: 0 })).toMatchObject({ applied_writes: 0, failed_write: null });
    expect(peers({ applied_writes: -1, failed_write: 'x' })).toMatchObject({
      applied_writes: null,
      failed_write: null,
    });
    expect(peers({})).toMatchObject({ applied_writes: null, failed_write: null }); // an older server
  });
});

describe('variables', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reads the state from hello and from the variables messages, not from session messages', async () => {
    const { client, deliver } = setup();
    expect(client.variables.state.get().status).toBe('unknown');
    await deliver(hello(null));
    // No run: run_id null and unknown (protocol 7 has no `off`)
    expect(client.variables.state.get()).toMatchObject({ run_id: null, status: 'unknown' });
    await deliver(hello(1, { ...ready(), state: 'connecting' }));
    expect(client.variables.state.get()).toMatchObject({
      run_id: '1',
      status: 'connecting',
      peers: [{}],
    });
    await deliver({ type: 'variables', run_id: '1', variables: ready() });
    const state = client.variables.state.get();
    expect(state.status).toBe('ready');
    expect(state.peers[0].variables[0]).toEqual({
      name: 'engine.demand',
      type: 'real',
      role: 'input',
      writable: true,
      builtin: false,
      unit: '%',
      min: 0,
      max: 100,
      step: null,
      description: '',
      enum: null,
    });
    // A session notification of the same run has no variables: keep the current state
    await deliver({ type: 'session', session: summary(1) });
    expect(client.variables.state.get()).toBe(state);
    // Another run started: unknown until its variables arrive
    await deliver({ type: 'session', session: summary(2) });
    expect(client.variables.state.get()).toMatchObject({
      run_id: '2',
      status: 'unknown',
      peers: [],
    });
    await deliver({
      type: 'variables',
      run_id: '2',
      variables: {
        state: 'failed',
        reason: 'the control server cannot be reached',
        initial: {
          state: 'failed',
          code: 'missing-agent',
          peer: null,
          reason: 'the control server cannot be reached',
        },
        peers: [],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });
    expect(client.variables.state.get()).toMatchObject({
      run_id: '2',
      status: 'failed',
      reason: 'the control server cannot be reached',
    });
  });

  it('strictly rejects malformed initial, step0_eligible, and broken members with ProtocolError', () => {
    expect(() => readVariables(null, null)).toThrow();
    expect(() =>
      readVariables(
        {
          state: 'ready',
          reason: null,
          peers: [{ name: 'A', connected: true, step0_eligible: true, variables: [] }],
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
        },
        '4',
      ),
    ).toThrow(/initial/);
    expect(() =>
      readVariables(
        {
          state: 'ready',
          reason: null,
          initial: { state: 'ready' },
          peers: [{ name: 'A', connected: true, variables: [] }],
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
        },
        '4',
      ),
    ).toThrow(/step0_eligible/);
    expect(() =>
      readVariables(
        {
          state: 'ready',
          reason: null,
          initial: { state: 'ready' },
          peers: [
            {
              name: 'A',
              connected: true,
              step0_eligible: true,
              variables: [
                {
                  name: 'x',
                  type: 'real',
                  role: 'output',
                  writable: false,
                  availability: 'active',
                },
                7,
              ],
            },
          ],
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
        },
        '4',
      ),
    ).toThrow();
  });

  it('preserves builtin flags for built-in and user-defined variables', () => {
    const varDef = (name: string, builtin: boolean) => ({
      name,
      type: 'integer',
      role: 'output',
      writable: false,
      builtin,
      unit: '',
      min: null,
      max: null,
      step: null,
      description: '',
      enum: null,
      availability: 'active',
    });
    const state = readVariables(
      {
        state: 'ready',
        reason: null,
        initial: { state: 'ready' },
        peers: [
          {
            name: 'Engine',
            connected: true,
            step0_eligible: true,
            variables: [
              varDef('ecu.connected', true),
              varDef('peer.steps', true),
              varDef('j1939.CAN1.frames_sent', true),
              varDef('can.CAN1.frames_rx', true),
              varDef('lin.LIN1.frames_tx', true),
              varDef('eth.ETH1.frames_rx', true),
              varDef('engine.speed', false),
            ],
          },
        ],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
      '7',
    );
    expect(state.peers[0].variables.map((v) => [v.name, v.builtin])).toEqual([
      ['ecu.connected', true],
      ['peer.steps', true],
      ['j1939.CAN1.frames_sent', true],
      ['can.CAN1.frames_rx', true],
      ['lin.LIN1.frames_tx', true],
      ['eth.ETH1.frames_rx', true],
      ['engine.speed', false],
    ]);
  });

  it('merges the watches of one variable into one subscription, at the shortest period asked', async () => {
    const { client, sent, deliver } = setup();
    await deliver(hello(1, ready()));
    const a = client.variables.watch([ENGINE, SPEED], { periodMs: 500 });
    const b = client.variables.watch([ENGINE], { periodMs: 500 });
    await vi.advanceTimersByTimeAsync(0);
    // Two watches on the same variable make one subscription (additions and removals are sent once, together)
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: [ENGINE, SPEED], period_ms: 500 }]);
    // When a watch with a shorter interval arrives, the variable moves to the shorter subscription (requested intervals
    // are rounded to the tiers) and the slower bucket shrinks in place on the same watch id without dropping in-flight frames
    const c = client.variables.watch([ENGINE], { periodMs: 60 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(1)).toEqual([
      { type: 'watch', id: 2, variables: [ENGINE], period_ms: 50 },
      { type: 'watch', id: 1, variables: [SPEED], period_ms: 500 },
    ]);
    // Values reach every watch that observes the variable
    await deliver(values(2, 120, false, engine(110, 40)));
    for (const watch of [a, b, c]) {
      expect(watch.values.get()).toEqual({
        Engine: {
          'engine.demand': {
            value: 40,
            sampleMs: 110,
            simMs: 120,
            paused: false,
            simNs: null,
            timeEpoch: null,
            holding: null,
            sampleNs: null,
            sampleSeq: null,
          },
        },
      });
    }
    expect(a.value(SPEED)).toBeUndefined();
    // After a stop, the subscriptions follow the remaining watches (expanding the 500 ms bucket rotates its watch id).
    // Stopping the last one drops the subscription
    c.close();
    c.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(3)).toEqual([
      { type: 'unwatch', id: 2 },
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 3, variables: [ENGINE, SPEED], period_ms: 500 },
    ]);
    a.close();
    b.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(6)).toEqual([{ type: 'unwatch', id: 3 }]);
    // A stopped watch receives nothing more
    await deliver(values(3, 300, false, engine(290, 50)));
    expect(a.values.get()['Engine']?.['engine.demand']?.value).toBe(40);
    expect(a.value(ENGINE)).toBeUndefined();
  });

  it('asks for the periods the server takes, and for all when a watch wants all', async () => {
    const { client, sent, deliver } = setup();
    await deliver(hello(1, ready()));
    client.variables.watch([ENGINE], { periodMs: 1 }); // Never requests less than the server's lower limit
    client.variables.watch([SPEED]); // Default 100 ms
    const all = client.variables.watch('all', { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    // A variable at the same interval as "all" arrives through the "all" subscription, so it is not requested by name
    expect(sent()).toEqual([
      { type: 'watch', id: 1, variables: 'all', period_ms: 100 },
      { type: 'watch', id: 2, variables: [ENGINE], period_ms: 20 },
    ]);
    await deliver(
      values(1, 10, false, {
        ...engine(0, 1, 2),
        Body: { sample_ms: 0, values: { lamp: true, t: null } },
      }),
    );
    expect(all.values.get()).toEqual({
      Engine: {
        'engine.demand': {
          value: 1,
          sampleMs: 0,
          simMs: 10,
          paused: false,
          simNs: null,
          timeEpoch: null,
          holding: null,
          sampleNs: null,
          sampleSeq: null,
        },
        'engine.speed': {
          value: 2,
          sampleMs: 0,
          simMs: 10,
          paused: false,
          simNs: null,
          timeEpoch: null,
          holding: null,
          sampleNs: null,
          sampleSeq: null,
        },
      },
      Body: {
        lamp: {
          value: true,
          sampleMs: 0,
          simMs: 10,
          paused: false,
          simNs: null,
          timeEpoch: null,
          holding: null,
          sampleNs: null,
          sampleSeq: null,
        },
        t: {
          value: null,
          sampleMs: 0,
          simMs: 10,
          paused: false,
          simNs: null,
          timeEpoch: null,
          holding: null,
          sampleNs: null,
          sampleSeq: null,
        },
      },
    });
  });

  it('subscribes again after a reconnection, also for watches made while it was not connected', async () => {
    const { client, sockets, socket, sent, deliver } = setup();
    await deliver(hello(1, ready()));
    const first = socket();
    const watch = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    await deliver(values(1, 10, true, engine(0, 5)));
    first.fail();
    client.variables.watch([SPEED], { periodMs: 20 }); // Added while disconnected
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets.sockets.length).toBe(2);
    client.variables.watch('all', { periodMs: 1000 }); // Added while connecting
    socket().open();
    // After authentication, all current subscriptions (with the same ids)
    expect((socket().sent[0] as { type: string }).type).toBe('auth');
    expect(sent()).toEqual([
      { type: 'watch', id: 3, variables: 'all', period_ms: 1000 },
      { type: 'watch', id: 1, variables: [ENGINE], period_ms: 100 },
      { type: 'watch', id: 2, variables: [SPEED], period_ms: 20 },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().length).toBe(3); // The same content is not resent
    // Back in the same run: the values are kept. For another run they are dropped
    await deliver(hello(1, ready()));
    expect(watch.value(ENGINE)?.value).toBe(5);
    await deliver(hello(2, ready()));
    expect(watch.values.get()).toEqual({});
    // A value of the previous run arriving late is not applied
    await deliver(values(1, 20, false, engine(10, 6), 1));
    expect(watch.values.get()).toEqual({});
  });

  it('keeps a bounded history per variable, in sample order, for the run it belongs to', async () => {
    const { client, deliver } = setup();
    await deliver(hello(1, ready()));
    const short = client.variables.watch([ENGINE], { history: 3 });
    const long = client.variables.watch([ENGINE, SPEED], { history: 5 });
    const none = client.variables.watch([ENGINE]);
    for (let n = 1; n <= 7; n++)
      await deliver(values(1, n * 10, false, engine(n * 10, n, n % 2 === 0)));
    // A value of the same step arriving again (while paused and so on) adds no point
    await deliver(values(1, 70, true, engine(70, 7, false)));
    expect(short.history(ENGINE)).toEqual([
      { sampleMs: 50, value: 5 },
      { sampleMs: 60, value: 6 },
      { sampleMs: 70, value: 7 },
    ]);
    expect(long.history(ENGINE).map((p) => p.value)).toEqual([3, 4, 5, 6, 7]);
    expect(long.history(SPEED).map((p) => p.value)).toEqual([false, true, false, true, false]);
    expect(short.history(SPEED)).toEqual([]);
    expect(none.history(ENGINE)).toEqual([]);
    expect(short.value(ENGINE)).toEqual({
      value: 7,
      sampleMs: 70,
      simMs: 70,
      paused: true,
      simNs: null,
      timeEpoch: null,
      holding: null,
      sampleNs: null,
      sampleSeq: null,
    });
    // A non-finite value (arriving as null) is one point too
    await deliver(values(1, 80, false, engine(80, null)));
    expect(short.history(ENGINE)[2]).toEqual({ sampleMs: 80, value: null });
    // Empty again once the run changes
    await deliver({ type: 'session', session: summary(2) });
    expect(long.history(ENGINE)).toEqual([]);
    await deliver(
      { type: 'variables', run_id: '2', variables: ready() },
      values(1, 5, false, engine(0, 9), 2),
    );
    expect(long.history(ENGINE)).toEqual([{ sampleMs: 0, value: 9 }]);
    // A stopped watch returns no history. The history of a variable nobody requests history for any more is dropped
    short.close();
    long.close();
    expect(short.history(ENGINE)).toEqual([]);
    const again = client.variables.watch([ENGINE], { history: HISTORY_MAX * 10 });
    expect(again.history(ENGINE)).toEqual([]);
    for (let n = 1; n <= 3; n++) await deliver(values(1, n, false, engine(n, n), 2));
    expect(again.history(ENGINE).length).toBe(3);
  });

  it('does not merge an older hello operation into a newer run with the same sequence', async () => {
    const { client, http, deliver } = setup();
    let written: Promise<unknown> | null = null;
    let started = false;
    const unsubscribe = client.variables.state.subscribe((state) => {
      if (started || state.run_id !== '2' || state.status !== 'ready') return;
      started = true;
      written = client.variables.write({ Engine: { 'engine.demand': 40 } });
      http.expectOne('api/write').flush({ run_id: '2', operation: 7 });
    });
    await deliver(
      hello(1, ready([listed(7, 'rejected', true)])),
      { type: 'session', session: summary(2) },
      { type: 'variables', run_id: '2', variables: ready() },
      operation(7, 'applied', true, { applied_at_ms: 20 }, 2),
    );
    expect(started).toBe(true);
    await expect(written).resolves.toMatchObject({ run_id: '2', seq: 7, state: 'applied' });
    expect(client.variables.operations.get()).toMatchObject([
      { run_id: '2', seq: 7, state: 'applied' },
    ]);
    unsubscribe();
    client.close();
  });

  it('accepts a same-batch variables snapshot after a synchronous run response', async () => {
    const { client, http, deliver } = setup();
    await deliver(hello(1, ready()));
    const started = client.run.start({ file: 'a.yaml', disable: [] });
    const request = http.expectOne('api/run');
    let answered = false;
    const unsubscribe = client.session.session.subscribe((session) => {
      if (answered || session?.id !== '2') return;
      answered = true;
      request.flush({ instance: 'x', run_id: '2' });
    });
    await deliver(
      { type: 'session', session: summary(2) },
      { type: 'variables', run_id: '2', variables: ready() },
    );
    await started;
    expect(answered).toBe(true);
    expect(client.variables.state.get()).toMatchObject({ run_id: '2', status: 'ready' });
    expect(client.variables.state.get().peers[0]?.variables[0]?.name).toBe('engine.demand');
    unsubscribe();
    client.close();
  });

  it('clears readings and history when a new server reuses the session id', async () => {
    const { client, deliver } = setup();
    await deliver(hello(1, ready()));
    const watch = client.variables.watch([ENGINE], { history: 10 });
    await deliver(values(1, 10, false, engine(10, 4)));
    expect(watch.history(ENGINE)).toHaveLength(1);
    let historyDuringSessionNotification: unknown = null;
    const unsubscribe = client.session.session.subscribe(() => {
      historyDuringSessionNotification = watch.history(ENGINE);
    });
    await deliver({ ...hello(1, ready()), instance: 'new-server' });
    expect(historyDuringSessionNotification).toEqual([]);
    unsubscribe();
    expect(watch.history(ENGINE)).toEqual([]);
    expect(watch.value(ENGINE)).toBeUndefined();
    await deliver(values(1, 20, false, engine(20, 8)));
    expect(watch.history(ENGINE)).toEqual([{ sampleMs: 20, value: 8 }]);
  });

  it('accepts a smaller session id after the server instance changes', async () => {
    const { client, deliver } = setup();
    await deliver(hello(9, ready()));
    await deliver({ ...hello(1, ready()), instance: 'new-server' });
    expect(client.variables.state.get()).toMatchObject({ run_id: '1', status: 'ready' });
    client.close();
  });

  it('resolves a write when the operation is applied, whichever comes first, the answer or the result', async () => {
    const { client, http, deliver } = setup();
    await deliver(hello(1, ready()));
    const first = client.variables.write(
      { Engine: { 'engine.demand': 40 } },
      { atMs: 100, late: 'apply' },
    );
    const request = http.expectOne('api/write');
    expect(request.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.demand': 40 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
      at_ms: 100,
      late: 'apply',
    });
    request.flush({ run_id: '1', operation: 7 });
    await deliver(operation(7, 'sent', false), operation(7, 'queued', false));
    expect(client.variables.operations.get().map((o) => o.state)).toEqual(['queued']);
    await deliver(
      operation(7, 'applied', true, { applied_at_ms: 100, late: true, applied_writes: 1 }),
    );
    await expect(first).resolves.toEqual({
      run_id: '1',
      seq: 7,
      state: 'applied',
      done: true,
      peers: {
        Engine: {
          state: 'applied',
          applied_at_ms: 100,
          late: true,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    // The result arrived before the HTTP answer
    const second = client.variables.write({ Engine: { 'engine.demand': 41 } });
    await deliver(operation(8, 'applied', true, { applied_at_ms: 110 }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 8 });
    await expect(second).resolves.toMatchObject({ seq: 8, state: 'applied' });
    // A settled operation is not set back by an old state arriving late
    await deliver(operation(8, 'queued', false));
    expect(client.variables.operations.get().map((o) => [o.seq, o.state])).toEqual([
      [7, 'applied'],
      [8, 'applied'],
    ]);
    http.verify();
  });

  it('tells when the server queued a write via enqueue(), before its result, and not when it refused it', async () => {
    const { client, http, deliver } = setup();
    await deliver(hello(1, ready()));
    const queuedPromise = client.variables.enqueue({ Engine: { 'engine.demand': 40 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 7 });
    const queued = await queuedPromise;
    expect(queued).toMatchObject({ run_id: '1', seq: 7 });
    const applied = queued.applied();
    await deliver(operation(7, 'applied', true, { applied_at_ms: 100 }));
    await expect(applied).resolves.toMatchObject({ seq: 7 });

    // Refused write rejects enqueue() directly
    const refused = client.variables.enqueue({ Engine: { 'engine.demand': 400 } });
    http
      .expectOne('api/write')
      .flush(
        { error: { code: 'invalid-field', message: 'out of range', detail: null } },
        { status: 400, statusText: 'Bad Request' },
      );
    await expect(refused).rejects.toMatchObject({ kind: 'refused', code: 'invalid-field' });
  });

  it('rejects a write that was refused, not applied, or not answered, and says which', async () => {
    const { client, http, deliver } = setup();
    await deliver(hello(1, ready()));
    const refusedExample = httpExample('error-not-writable');
    const refused = client.variables.write({ Engine: { 'engine.speed': 900 } });
    http
      .expectOne('api/write')
      .flush(refusedExample?.response, { status: 400, statusText: 'Bad Request' });
    await expect(refused).rejects.toMatchObject({
      name: 'WriteError',
      kind: 'refused',
      code: 'not-writable',
      operation: null,
    });

    const failed = client.variables.write({ Engine: { 'engine.demand': 1 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    const caught = failed.catch((e: unknown) => e);
    await deliver(
      operation(3, 'rejected', true, { reason: 'the setter failed', applied_writes: 0 }),
    );
    const error = (await caught) as WriteError;
    expect(error).toBeInstanceOf(WriteError);
    expect(error).toMatchObject({ kind: 'failed', operation: { seq: 3, state: 'rejected' } });
    expect(error.message).toBe(
      'the write (operation 3) was not applied: Engine: rejected (the setter failed)',
    );

    // No answer came: unknown whether it was applied (with the last known state attached)
    const silent = client.variables.write({ Engine: { 'engine.demand': 2 } }, { timeoutMs: 3000 });
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    const waited = silent.catch((e: unknown) => e);
    await deliver(operation(4, 'queued', false));
    await vi.advanceTimersByTimeAsync(3000);
    expect(await waited).toMatchObject({
      kind: 'no-answer',
      operation: { seq: 4, state: 'queued' },
    });
    expect(((await waited) as WriteError).message).toContain(
      'no result of the write (operation 4) came in 3 s',
    );
    // A result arriving after the timeout still goes into the list of operations
    await deliver(operation(4, 'applied', true));
    expect(client.variables.operations.get().find((o) => o.seq === 4)?.state).toBe('applied');

    // No HTTP answer: unknown whether the server received it
    const lost = client.variables.write({ Engine: { 'engine.demand': 3 } });
    http.expectOne('api/write').fail(HttpError.noAnswer('POST', 'api/write', 30000));
    await expect(lost).rejects.toMatchObject({ kind: 'no-answer', code: null });

    // The run changed while waiting, or the client was closed
    const old = client.variables.write({ Engine: { 'engine.demand': 4 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 5 });
    const replaced = old.catch((e: unknown) => e);
    await deliver(
      { type: 'session', session: summary(2) },
      { type: 'variables', run_id: '2', variables: ready() },
    );
    expect(await replaced).toMatchObject({ kind: 'no-answer' });
    const open = client.variables.write({ Engine: { 'engine.demand': 5 } });
    http.expectOne('api/write').flush({ run_id: '2', operation: 6 });
    const closed = open.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    client.close();
    expect(await closed).toMatchObject({ kind: 'closed' });
    http.verify();
  });

  it('immediately settles open write to disconnected/unknown on WS drop and never resurrects from reconnect summary (S-2)', async () => {
    const { client, http, socket, deliver } = setup();
    await deliver(hello(1, ready()));
    const write = client.variables
      .write({ Engine: { 'engine.demand': 40 } })
      .catch((e: unknown) => e);
    http.expectOne('api/write').flush({ run_id: '1', operation: 9 });
    socket().fail();
    expect(await write).toMatchObject({
      kind: 'no-answer',
      code: 'disconnected',
      operation: { run_id: '1', seq: 9 },
    });
    await vi.advanceTimersByTimeAsync(500);
    socket().open();
    const sent = operation(9, 'applied', true, { applied_at_ms: 0 });
    const kept = { seq: sent.seq, state: sent.state, done: sent.done, peers: sent.peers };
    await deliver(hello(1, ready([kept])));
    expect(client.variables.operations.get().find((o) => o.seq === 9)?.state).toBe('applied');
  });

  it('writes to the run it sees, and gives up a write whose answer comes after the run changed', async () => {
    const { client, http, deliver } = setup();
    // The run is not known yet: refused without sending
    await expect(client.variables.write({ Engine: { 'engine.demand': 1 } })).rejects.toMatchObject({
      kind: 'refused',
      code: 'not-running',
    });
    http.expectNone('api/write');
    await deliver(hello(1, ready()));
    const enqueued = client.variables
      .enqueue({ Engine: { 'engine.demand': 2 } })
      .catch((e: unknown) => e);
    const request = http.expectOne('api/write');
    expect(request.request.body).toMatchObject({ run_id: '1' });
    // The next run started before the answer
    await deliver(
      { type: 'session', session: summary(2) },
      { type: 'variables', run_id: '2', variables: ready() },
    );
    expect(await enqueued).toMatchObject({ kind: 'no-answer' });
    // A late answer for the previous run: ignored
    request.flush({ run_id: '1', operation: 3 });
    await vi.advanceTimersByTimeAsync(0);
    // The next write is aimed at the new run
    const next = client.variables.write({ Engine: { 'engine.demand': 3 } }).catch(() => undefined);
    expect(http.expectOne('api/write').request.body).toMatchObject({ run_id: '2' });
    client.close();
    await next;
  });

  it('settles all pre-disconnect writes on WS drop regardless of post-reconnect summary boundary (S-2)', async () => {
    const { client, http, socket, deliver } = setup();
    await deliver(hello(1, ready()));
    const openBeforeDrop = client.variables
      .write({ Engine: { 'engine.demand': 40 } })
      .catch((e: unknown) => e);
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    await deliver(operation(3, 'queued', false));
    socket().fail();
    expect(await openBeforeDrop).toMatchObject({
      kind: 'no-answer',
      code: 'disconnected',
      operation: { run_id: '1', seq: 3 },
    });
    await vi.advanceTimersByTimeAsync(500);
    socket().open();
    const kept = [listed(3, 'queued', false)];
    for (let seq = 40; seq < 72; seq++) kept.push(listed(seq, 'applied', true));
    await deliver(hello(1, ready(kept, { operations_from_seq: 40, operations_open_omitted: 0 })));
    // A write sent AFTER reconnect on the new generation L' resolves normally
    const afterReconnect = client.variables.write({ Engine: { 'engine.demand': 41 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 80 });
    await deliver(operation(80, 'applied', true));
    await expect(afterReconnect).resolves.toMatchObject({ seq: 80, state: 'applied' });
  });

  it('says so when the server does not keep track of an open write any more', async () => {
    const { client, http, deliver } = setup();
    await deliver(hello(1, ready()));
    const write = client.variables
      .write({ Engine: { 'engine.demand': 40 } })
      .catch((e: unknown) => e);
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    const kept = [listed(5, 'queued', false), listed(6, 'queued', false)];
    await deliver(hello(1, ready(kept, { operations_from_seq: 5, operations_open_omitted: 4 })));
    const error = (await write) as WriteError;
    expect(error).toMatchObject({ kind: 'no-answer' });
    expect(error.message).toContain('does not keep track of the write (operation 1)');
  });

  it('immediately settles in-flight HTTP writes on WS drop and ignores late HTTP answers after reconnect (S-2)', async () => {
    const { client, http, socket, deliver } = setup();
    await deliver(hello(1, ready()));
    const write = (value: number) =>
      client.variables.enqueue({ Engine: { 'engine.demand': value } }).catch((e: unknown) => e);
    const w1 = write(1);
    const w2 = write(2);
    const w3 = write(3);
    const requests = http.requests.splice(0);
    socket().fail();
    expect(await w1).toMatchObject({ kind: 'no-answer', code: 'disconnected' });
    expect(await w2).toMatchObject({ kind: 'no-answer', code: 'disconnected' });
    expect(await w3).toMatchObject({ kind: 'no-answer', code: 'disconnected' });
    await vi.advanceTimersByTimeAsync(500);
    socket().open();
    const kept = [listed(4, 'applied', true), listed(5, 'queued', false)];
    await deliver(hello(1, ready(kept, { operations_from_seq: 4, operations_open_omitted: 0 })));
    // Late HTTP answers from pre-disconnect generation L are ignored and never resurrect settled Promises
    requests[0].flush({ run_id: '1', operation: 3 });
    requests[1].flush({ run_id: '1', operation: 4 });
    requests[2].flush({ run_id: '1', operation: 5 });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('keeps a bounded list of operations', async () => {
    const { client, deliver } = setup();
    await deliver(hello(1, ready()));
    const messages = [];
    for (let seq = 1; seq <= OPERATIONS_KEPT + 10; seq++)
      messages.push(operation(seq, 'applied', true));
    await deliver(
      ...messages,
      operation(5, 'applied', true, {}, 99),
      { type: 'operation', run_id: '1' },
      'junk',
    );
    const kept = client.variables.operations.get();
    expect(kept.length).toBe(OPERATIONS_KEPT);
    expect([kept[0].seq, kept[kept.length - 1].seq]).toEqual([11, OPERATIONS_KEPT + 10]);
  });

  it('calls a run holding while it stands still before its first step, as the launcher says', async () => {
    const { client, http, deliver } = setup();
    const app = httpExample('app').response;
    const loading = client.loadApp();
    http.expectOne('api/app').flush(app);
    await loading;
    const standing = {
      ...summary(1, ready()),
      phase: 'waiting',
      start_paused: true,
      time: null,
      result: null,
      launcher_state: holdingState,
    };
    await deliver(hello(1), { type: 'synced', run_id: '1', last_seq: 0 });
    expect(isHolding(client.session.session.get())).toBe(false);
    await deliver({ ...hello(1), session: standing }, { type: 'synced', run_id: '1', last_seq: 0 });
    expect(isHolding(client.session.session.get())).toBe(true);
    // The first step has begun (a resume, a step): the launcher's next state says so
    await deliver({
      type: 'event',
      run_id: '1',
      event: {
        event: 'state',
        t_ms: 0,
        ...holdingState,
        seq: 6,
        rev: 6,
        phase: 'running',
        holding: false,
      },
    });
    expect(isHolding(client.session.session.get())).toBe(false);
  });
});

describe('variables: what the review found', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('calls a write the server could not confirm no-answer, with the code, not refused', async () => {
    const { client, http, deliver } = setup();
    await deliver(hello(1, ready()));
    for (const [status, code] of [
      [504, 'write-timeout'],
      [502, 'write-failed'],
      [500, 'internal'], // The server failed midway: possibly after passing it to the launcher
    ] as const) {
      const write = client.variables
        .write({ Engine: { 'engine.demand': 1 } })
        .catch((e: unknown) => e);
      http
        .expectOne('api/write')
        .flush(
          { error: { code, message: 'no answer in 5 s', detail: null } },
          { status, statusText: '' },
        );
      const error = (await write) as WriteError;
      expect(error).toMatchObject({ kind: 'no-answer', code, operation: null });
      expect(error.message).toContain('may have been taken');
    }
    // Only what is known not to have been sent is refused
    const busy = client.variables
      .write({ Engine: { 'engine.demand': 1 } })
      .catch((e: unknown) => e);
    http
      .expectOne('api/write')
      .flush(
        { error: { code: 'write-busy', message: 'busy', detail: null } },
        { status: 503, statusText: '' },
      );
    expect(await busy).toMatchObject({ kind: 'refused', code: 'write-busy' });
  });

  it('caps huge finite timeouts, rejects non-positive/non-finite timeouts and unknown fields, and clears on close()', async () => {
    const { client, http, deliver } = setup();
    await deliver(hello(1, ready()));
    for (const bad of [Infinity, -Infinity, NaN, -5, 0]) {
      await expect(
        client.variables.write({ Engine: { 'engine.demand': 1 } }, { timeoutMs: bad }),
      ).rejects.toMatchObject({ kind: 'refused', code: 'invalid-argument' });
    }
    await expect(
      client.variables.write({ Engine: { 'engine.demand': 1 } }, {
        onAccepted: () => undefined,
      } as never),
    ).rejects.toMatchObject({ kind: 'refused', code: 'unknown-field' });
    http.expectNone('api/write');

    const outcomes: Record<string, string> = {};
    const defaultWrite = client.variables.write({ Engine: { 'engine.demand': 1 } });
    defaultWrite.then(
      () => (outcomes['default'] = 'applied'),
      (e: WriteError) => (outcomes['default'] = e.kind),
    );
    http.expectOne('api/write').flush({ run_id: '1', operation: 101 });

    const hugeWrite = client.variables.write(
      { Engine: { 'engine.demand': 1 } },
      { timeoutMs: 2 ** 40 },
    );
    hugeWrite.then(
      () => (outcomes['huge'] = 'applied'),
      (e: WriteError) => (outcomes['huge'] = e.kind),
    );
    http.expectOne('api/write').flush({ run_id: '1', operation: 102 });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(outcomes).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcomes).toEqual({ default: 'no-answer' });
    await vi.advanceTimersByTimeAsync(24 * 3600 * 1000);
    expect(outcomes).toEqual({ default: 'no-answer' });
    await deliver(operation(102, 'applied', true));
    expect(outcomes).toEqual({ default: 'no-answer', huge: 'applied' });

    const openWrite = client.variables.write(
      { Engine: { 'engine.demand': 1 } },
      { timeoutMs: 2 ** 40 },
    );
    openWrite.then(
      () => (outcomes['open'] = 'applied'),
      (e: WriteError) => (outcomes['open'] = e.kind),
    );
    http.expectOne('api/write').flush({ run_id: '1', operation: 103 });
    const flying = client.variables
      .write({ Engine: { 'engine.demand': 2 } })
      .catch((e: unknown) => e);
    client.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes['open']).toBe('closed');
    expect(await flying).toMatchObject({ kind: 'closed' });
    http.expectOne('api/write').flush({ run_id: '1', operation: 999 }); // A late answer is no longer used
    expect(vi.getTimerCount()).toBe(0);
  });

  it('applies a result that came in the same batch as the next run before it gives the write up', async () => {
    const { client, http, deliver } = setup();
    await deliver(hello(1, ready()));
    const write = client.variables.write({ Engine: { 'engine.demand': 1 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 5 });
    await deliver(operation(5, 'applied', true), { type: 'session', session: summary(2) });
    await expect(write).resolves.toMatchObject({ seq: 5, state: 'applied' });
    expect(client.variables.operations.get()).toEqual([]); // The new run's operations start empty
  });

  it('takes room for a history as points come, up to what was asked and to a total', async () => {
    const { client, deliver } = setup();
    await deliver(hello(1, ready()));
    // Size reserved in Node's ArrayBuffers (histories are kept in Float64Arrays)
    const node = globalThis as unknown as { process: { memoryUsage(): { arrayBuffers: number } } };
    const buffers = () => node.process.memoryUsage().arrayBuffers;
    const before = buffers();
    // Requesting full-size histories for every variable takes no memory until values arrive
    const all = client.variables.watch('all', { history: HISTORY_MAX });
    const named = client.variables.watch([ENGINE], { history: HISTORY_MAX });
    expect(buffers() - before).toBeLessThan(1024 * 1024);
    const many: Record<string, number> = {};
    for (let n = 0; n < 1000; n++) many[`v${n}`] = n;
    await deliver(
      values(1, 10, false, { Engine: { sample_ms: 0, values: { ...many, 'engine.demand': 1 } } }),
    );
    expect(buffers() - before).toBeLessThan(2 * 1024 * 1024);
    expect(all.history({ peer: 'Engine', name: 'v7' })).toEqual([{ sampleMs: 0, value: 7 }]);
    expect(named.history(ENGINE)).toEqual([{ sampleMs: 0, value: 1 }]);
    // When the run changes, the histories of the previous run's variables go with their memory (no growth as names keep
    // changing)
    await deliver(
      { type: 'session', session: summary(2) },
      { type: 'variables', run_id: '2', variables: ready() },
    );
    expect(all.history({ peer: 'Engine', name: 'v7' })).toEqual([]);
    await deliver(values(1, 10, false, engine(0, 3), 2));
    expect(named.history(ENGINE)).toEqual([{ sampleMs: 0, value: 3 }]);
    all.close();
    named.close();
    expect(HISTORY_TOTAL_MAX).toBeGreaterThan(HISTORY_MAX);
  });

  it('keeps fewer points than asked once the histories together are at their total', () => {
    // 1,000 variables each requesting HISTORY_MAX: exceeds HISTORY_TOTAL_MAX (2M) once buffers try to grow past 1,024 -> 2,048
    const store = new HistoryStore();
    const keys = Array.from({ length: 1000 }, (_, n) => `Engine\0v${n}`);
    store.syncDemands(0, new Map(keys.map((k) => [k, HISTORY_MAX])));
    const steps = 2100;
    for (let n = 0; n < steps; n++) {
      for (const key of keys) store.record(key, n, n);
    }
    const sizes = keys.map((key) => store.last(key, HISTORY_MAX).length);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(HISTORY_TOTAL_MAX);
    expect(Math.max(...sizes)).toBeLessThan(HISTORY_MAX);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(1024); // Every variable keeps its newest points
    for (const key of keys.slice(0, 3)) {
      const points = store.last(key, HISTORY_MAX);
      expect(points[points.length - 1]?.sampleMs).toBe(steps - 1);
    }
    store.syncDemands(0, new Map());
    expect(store.last(keys[0], HISTORY_MAX)).toEqual([]);
  });

  it('shares one history per signal and releases its reservation when the last demand closes', () => {
    const registry = new WatchRegistry({
      send: () => undefined,
      onError: (error) => {
        throw error;
      },
      limits: () => ({}),
      defaultWatchPeriodMs: 100,
      clearProblem: () => undefined,
    });
    const store = (registry as unknown as { histories: HistoryStore }).histories;
    const reserved = () => (store as unknown as { historyReserved: number }).historyReserved;
    const key = ({ peer, name }: typeof ENGINE) => `${peer}\0${name}`;
    const fill = (ref: typeof ENGINE, count: number) => {
      const signalKey = key(ref);
      for (let i = 1; i <= count; i++) store.record(signalKey, i, i);
    };

    const refs = Array.from({ length: 31 }, (_, i) => ({ peer: 'Engine', name: `small${i}` }));
    const small = registry.watch(refs, { history: 600 });
    const large = registry.watch([ENGINE], { history: HISTORY_MAX });
    for (const ref of refs) fill(ref, 600);
    fill(ENGINE, HISTORY_MAX);
    expect(reserved()).toBe(118_600);

    const extras = Array.from({ length: 19 }, (_, i) => ({ peer: 'Engine', name: `extra${i}` }));
    const pressure = registry.watch(extras, { history: HISTORY_MAX });
    for (const ref of extras) fill(ref, HISTORY_MAX);
    const last = extras[18];
    expect(reserved()).toBe(1_984_136);
    expect(reserved()).toBeLessThanOrEqual(HISTORY_TOTAL_MAX);
    expect(small.history(refs[0])).toHaveLength(600);
    expect(large.history(ENGINE)).toHaveLength(HISTORY_MAX);
    expect(pressure.history(last)).toHaveLength(65_536);

    const reduced = registry.watch([ENGINE], { history: 600 });
    large.close();
    expect(reduced.history(ENGINE)).toHaveLength(600);
    expect(store.last(key(ENGINE), HISTORY_MAX)).toHaveLength(600);
    expect(reduced.history(ENGINE)[0]?.sampleMs).toBe(HISTORY_MAX - 599);
    expect(reduced.history(ENGINE)[599]?.sampleMs).toBe(HISTORY_MAX);
    expect(reserved()).toBe(1_884_736);

    store.record(key(last), HISTORY_MAX + 1, 0);
    expect(reserved()).toBe(1_919_200);
    expect(pressure.history(last)).toHaveLength(65_537);

    reduced.close();
    expect(store.last(key(ENGINE), HISTORY_MAX)).toEqual([]);
    expect(reserved()).toBe(1_918_600);
    small.close();
    pressure.close();
    expect(reserved()).toBe(0);
  });

  it('lowers history growth limit and reserved budget when high-point demands are released', () => {
    const registry = new WatchRegistry({
      send: () => undefined,
      onError: (error) => {
        throw error;
      },
      limits: () => ({}),
      defaultWatchPeriodMs: 100,
      clearProblem: () => undefined,
    });
    const store = (registry as unknown as { histories: HistoryStore }).histories;
    const reserved = () => (store as unknown as { historyReserved: number }).historyReserved;
    const key = ({ peer, name }: typeof ENGINE) => `${peer}\0${name}`;

    const refs = Array.from({ length: 32 }, (_, i) => ({ peer: 'Engine', name: `sig_${i}` }));
    const high = refs.slice(0, 20).map((ref) => registry.watch([ref], { history: HISTORY_MAX }));
    const low = registry.watch(refs.slice(0, 20), { history: 600 });

    // Record 1 sample while high demands are active, then release all 20 high demands.
    for (const ref of refs.slice(0, 20)) store.record(key(ref), 1, 1);
    for (const watch of high) watch.close();

    // Stream 65,537 samples into the 20 lowered signals: buffers must cap at 600, never 100,000.
    for (let i = 2; i <= 65_537; i++) {
      for (const ref of refs.slice(0, 20)) store.record(key(ref), i, i);
    }
    expect(reserved()).toBe(20 * 600);
    expect(low.history(refs[0])).toHaveLength(600);
    expect(store.last(key(refs[0]), HISTORY_MAX)).toHaveLength(600);

    // Add 11 small signals (600) and 1 large signal (100,000): full budget must remain available.
    const moreSmall = registry.watch(refs.slice(20, 31), { history: 600 });
    const oneLarge = registry.watch([refs[31]], { history: HISTORY_MAX });
    for (const ref of refs.slice(20, 31)) {
      for (let i = 1; i <= 600; i++) store.record(key(ref), i, i);
    }
    for (let i = 1; i <= HISTORY_MAX; i++) store.record(key(refs[31]), i, i);

    expect(reserved()).toBe(118_600);
    expect(oneLarge.history(refs[31])).toHaveLength(HISTORY_MAX);
    expect(moreSmall.history(refs[20])).toHaveLength(600);

    // Shrinking an already-full 100,000 buffer to 600 frees its 99,400 excess slots immediately.
    const shrunkLarge = registry.watch([refs[31]], { history: 600 });
    oneLarge.close();
    expect(reserved()).toBe(32 * 600);
    expect(shrunkLarge.history(refs[31])).toHaveLength(600);
    expect(shrunkLarge.history(refs[31])[0]?.sampleMs).toBe(HISTORY_MAX - 599);

    low.close();
    moreSmall.close();
    shrunkLarge.close();
    expect(reserved()).toBe(0);
  });

  it('widens a small history when a watch of everything asks for more, and takes odd sizes as none', async () => {
    const { client, deliver } = setup();
    await deliver(hello(1, ready()));
    const small = client.variables.watch([ENGINE], { history: 2 });
    const all = client.variables.watch('all', { history: 5 });
    const none = client.variables.watch('all', { history: NaN });
    const negative = client.variables.watch([ENGINE], { history: -3 });
    for (let n = 1; n <= 6; n++) await deliver(values(1, n, false, engine(n, n)));
    expect(all.history(ENGINE).map((p) => p.value)).toEqual([2, 3, 4, 5, 6]);
    expect(small.history(ENGINE).map((p) => p.value)).toEqual([5, 6]);
    expect(none.history(ENGINE)).toEqual([]);
    expect(negative.history(ENGINE)).toEqual([]);
    // A value of the same step arrived changed while paused: replaces the last point (no point added)
    await deliver(values(1, 6, true, engine(6, 60)));
    expect(all.history(ENGINE).map((p) => p.value)).toEqual([2, 3, 4, 5, 60]);
    all.close();
    none.close();
    // The history of a variable no watch requests history for any more is removed
    small.close();
    const again = client.variables.watch([ENGINE], { history: 5 });
    expect(again.history(ENGINE)).toEqual([]);
  });

  it('asks for all when the names would make a message the server cuts the connection for', async () => {
    const { client, sent, deliver } = setup();
    await deliver(hello(1, ready()));
    const long = Array.from({ length: 1100 }, (_, n) => ({
      peer: 'Engine',
      name: 'n'.repeat(250) + n,
    }));
    const watch = client.variables.watch(long, { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: 'all', period_ms: 100 }]);
    // Of what arrives, only the watched variables are kept
    await deliver(
      values(1, 5, false, { Engine: { sample_ms: 0, values: { [long[3].name]: 3, other: 9 } } }),
    );
    expect(watch.values.get()).toEqual({
      Engine: {
        [long[3].name]: {
          value: 3,
          sampleMs: 0,
          simMs: 5,
          paused: false,
          simNs: null,
          timeEpoch: null,
          holding: null,
          sampleNs: null,
          sampleSeq: null,
        },
      },
    });
    // Short names are requested by name
    const short = client.variables.watch([ENGINE], { periodMs: 20 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()[1]).toEqual({ type: 'watch', id: 2, variables: [ENGINE], period_ms: 20 });
    short.close();
    watch.close();
  });

  it('tells when the server refused a watch, and keeps to the period the server takes', async () => {
    const { client, http, deliver } = setup();
    const app = httpExample('app').response as {
      limits: Record<string, number>;
    };
    const loading = client.loadApp();
    http
      .expectOne('api/app')
      .flush({ ...app, limits: { ...app.limits, watch_period_ms_max: 500 } });
    await loading;
    await deliver(hello(1, ready()));
    const slow = client.variables.watch([ENGINE], { periodMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.variables.watchProblem.get()).toBeNull();
    await deliver({
      type: 'error',
      run_id: null,
      code: 'too-many-watches',
      message: 'a connection has at most 16 watches',
      detail: { id: 1 },
    });
    expect(client.variables.watchProblem.get()).toEqual({
      code: 'too-many-watches',
      message: 'a connection has at most 16 watches',
    });
    // Cleared once the subscriptions are sent again
    const other = client.variables.watch([SPEED], { periodMs: 20 });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.variables.watchProblem.get()).toBeNull();
    slow.close();
    other.close();
  });

  it('does not call a run that ended before its first step one that waits to be resumed', async () => {
    const { client, http, deliver } = setup();
    const app = httpExample('app').response;
    const loading = client.loadApp();
    http.expectOne('api/app').flush(app);
    await loading;
    const standing = {
      ...summary(1, ready()),
      phase: 'waiting',
      start_paused: true,
      time: null,
      result: null,
      launcher_state: holdingState,
    };
    await deliver({ ...hello(1), session: standing }, { type: 'synced', run_id: '1', last_seq: 0 });
    expect(isHolding(client.session.session.get())).toBe(true);
    const dead = { ...standing, launcher: { ...standing.launcher, running: false, exit_code: 70 } };
    await deliver({ type: 'session', session: dead });
    expect(isHolding(client.session.session.get())).toBe(false);
  });

  it('forwards optional keepalive on write() without changing the request body', async () => {
    const { client, http, deliver } = setup();
    await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });

    const normal = client.variables.write({ Engine: { 'engine.demand': 10 } });
    const req1 = http.expectOne('api/write');
    expect(req1.request.keepalive).toBeUndefined();
    expect(req1.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.demand': 10 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    req1.flush({ run_id: '1', operation: 1 });
    await deliver(operation(1, 'applied', true));
    await expect(normal).resolves.toMatchObject({ seq: 1, state: 'applied' });

    const unloading = client.variables.write(
      { Engine: { 'engine.demand': 0 } },
      { keepalive: true },
    );
    const req2 = http.expectOne('api/write');
    expect(req2.request.keepalive).toBe(true);
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { 'engine.demand': 0 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    req2.flush({ run_id: '1', operation: 2 });
    await deliver(operation(2, 'applied', true));
    await expect(unloading).resolves.toMatchObject({ seq: 2, state: 'applied' });
  });
});

describe('the variables examples of the protocol', () => {
  let examples: Map<string, WebSocketExample>;
  beforeAll(async () => {
    examples = new Map((await webSocketExamples()).map((example) => [example.name, example]));
  });
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('follows a run with variables: the schema, the values while it stands still, the operation, the end', async () => {
    const { client, deliver } = setup();
    const watch = client.variables.watch([ENGINE, SPEED], { periodMs: 100, history: 10 });
    const seen: string[] = [];
    client.variables.state.subscribe((state) => seen.push(state.status));
    await deliver(...(examples.get('ws-variables')?.server ?? []));
    expect(seen.filter((s, i) => s !== seen[i - 1])).toEqual([
      'unknown',
      'connecting',
      'ready',
      'ended',
    ]);
    expect(client.variables.state.get().peers.map((p) => p.name)).toEqual(['Engine', 'Dashboard']);
    expect(watch.values.get()).toEqual({
      Engine: {
        'engine.demand': {
          value: 40,
          sampleMs: 200,
          simMs: 200,
          paused: true,
          simNs: 200_000_000n,
          timeEpoch: 1,
          holding: null,
          sampleNs: 200_000_000n,
          sampleSeq: 1n,
        },
        'engine.speed': {
          value: 600,
          sampleMs: 200,
          simMs: 200,
          paused: true,
          simNs: 200_000_000n,
          timeEpoch: 1,
          holding: null,
          sampleNs: 200_000_000n,
          sampleSeq: 1n,
        },
      },
    });
    expect(watch.history(ENGINE)).toEqual([{ sampleMs: 200, value: 40 }]);
    expect(client.variables.operations.get()).toMatchObject([
      { seq: 1, state: 'applied', done: true },
    ]);
    expect(client.session.notices.get().map((n) => n.message)).toEqual([
      expect.stringContaining('period_ms must be'),
    ]);
  });

  it('shows why the variables cannot be read', async () => {
    const { client, deliver } = setup();
    await deliver(hello(1), ...(examples.get('ws-variables-failed')?.server ?? []));
    expect(client.variables.state.get()).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('cannot be reached'),
    });
  });
});

describe('four-stage write contract and virtual-time watchdog', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const multiRateCheck = {
    vehicle_sil_check: 2,
    file: 'simulation.yaml',
    result: 'passed',
    errors: 0,
    warnings: 0,
    notes: 0,
    stop_at_ms: null,
    participants: [
      {
        name: 'Engine',
        role: 'ecu',
        enabled: true,
        manual: false,
        step_ms: null,
        reported: { step_ns: 10_000_000 },
        variables: [],
      },
      {
        name: 'Dashboard',
        role: 'ecu',
        enabled: true,
        manual: false,
        step_ms: null,
        reported: { step_ns: 5_000_000 },
        variables: [],
      },
    ],
    networks: [],
    findings: [],
    scenario: null,
  };

  const multiPeersVariables = (engineConnected = true, dashConnected = true) => ({
    state: 'ready',
    reason: null,
    initial: { state: 'ready' },
    peers: [
      {
        name: 'Engine',
        connected: engineConnected,
        step0_eligible: true,
        incarnation: 'inc-Engine',
        connection_id: engineConnected ? 1 : 0,
        variables: [
          {
            name: 'engine.demand',
            type: 'real',
            role: 'input',
            writable: true,
            builtin: false,
            availability: 'active',
            unit: '%',
            min: 0,
            max: 100,
            step: null,
            description: '',
            enum: null,
          },
        ],
      },
      {
        name: 'Dashboard',
        connected: dashConnected,
        step0_eligible: true,
        incarnation: 'inc-Dashboard',
        connection_id: dashConnected ? 1 : 0,
        variables: [
          {
            name: 'dash.brightness',
            type: 'real',
            role: 'input',
            writable: true,
            builtin: false,
            availability: 'active',
            unit: '%',
            min: 0,
            max: 100,
            step: null,
            description: '',
            enum: null,
          },
        ],
      },
    ],
    peers_omitted: 0,
    variables_omitted: 0,
    operations: [],
    operations_from_seq: 0,
  });

  const syncedRunHello = (
    id: string,
    launcherState: object,
    simMs: number | null = 0,
    vars: object = multiPeersVariables(),
  ) => [
    {
      type: 'hello',
      vehicle_sil_gui: 7,
      version: '0.1.0',
      instance: 'inst-1',
      runtime: defaultRuntime,
      allowed: serverAllowed(1, alreadyRunning),
      session: {
        id,
        state: 'running',
        launcher: {
          mode: 'cold',
          pid: 10,
          running: true,
          process_alive: true,
          exit_code: null,
          signal: null,
          silent_s: null,
        },
        stop: 'none',
        allowed: serverAllowed(1, alreadyRunning),
        timeline_url: null,
        intent: { start_paused: false },
        phase: 'running',
        speed: 1,
        check: multiRateCheck,
        time: simMs === null ? null : { sim_ms: simMs, actual_speed: 1 },
        launcher_state: launcherState,
        variables: vars,
      },
      replay: null,
    },
    { type: 'synced', run_id: id, last_seq: 1 },
  ];

  const makeState = (seq: number, fields: object) => ({
    seq,
    rev: seq,
    phase: 'running',
    paused: false,
    holding: false,
    paused_at_ms: null,
    speed: 1,
    pacing: 'on-time',
    stop: { requests: 0, by: null },
    scenario: false,
    allowed: { write: { ok: true, reason: null, message: null, caution: null } },
    outside: [],
    ...fields,
  });

  it('handles results arriving before applied() registration and never causes unhandled rejections when applied() is omitted', async () => {
    const { client, http, deliver } = setup();
    await deliver(...syncedRunHello('1', makeState(1, { paused: true, paused_at_ms: 0 }), 0));

    // 1) applied arrives before queued.applied() is registered
    const q1Promise = client.variables.enqueue({ Engine: { 'engine.demand': 55 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 11 });
    const q1 = await q1Promise;
    await deliver(operation(11, 'applied', true, { applied_at_ms: 10 }));
    await vi.advanceTimersByTimeAsync(60_000);
    const res1 = await q1.applied();
    expect(res1).toMatchObject({ seq: 11, state: 'applied' });

    // 2) terminal failure arrives after enqueue() but applied() is NEVER called -> zero unhandled rejection
    const q2Promise = client.variables.enqueue({ Engine: { 'engine.demand': 60 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 12 });
    await q2Promise;
    await deliver(operation(12, 'late', true, { reason: 'missed step' }));
    await vi.advanceTimersByTimeAsync(20_000);

    // 3) terminal failure already known when HTTP 200 arrives -> enqueue() rejects immediately with specific code
    const q3Promise = client.variables.enqueue({ Engine: { 'engine.demand': 65 } });
    await deliver(operation(13, 'invalid', true, { reason: 'out of range' }));
    http.expectOne('api/write').flush({ run_id: '1', operation: 13 });
    await expect(q3Promise).rejects.toMatchObject({
      kind: 'failed',
      code: 'invalid',
      operation: { seq: 13, state: 'invalid' },
    });

    // 4) 504 write-timeout with detail { operation, state: 'sent' } preserves partial operation metadata
    const q4Promise = client.variables.enqueue({ Engine: { 'engine.demand': 70 } });
    http.expectOne('api/write').flush(
      {
        error: {
          code: 'write-timeout',
          message: 'timed out waiting for queued',
          detail: { operation: 14, state: 'sent' },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await expect(q4Promise).rejects.toMatchObject({
      kind: 'no-answer',
      code: 'write-timeout',
      operation: { run_id: '1', seq: 14, state: 'sent', done: false },
    });
  });

  it('suspends across multi-rate pause/holding even when simMs >= requested atMs, then resolves or times out past due', async () => {
    const { client, http, deliver } = setup();
    await deliver(...syncedRunHello('1', makeState(1, { paused: true, paused_at_ms: 0 }), 0));

    // Multi-rate write at atMs: 5 -> Dashboard (5 ms) due at 5 ms, Engine (10 ms) due at 10 ms -> overall due = 10 ms
    const qPromise = client.variables.enqueue(
      { Engine: { 'engine.demand': 50 }, Dashboard: { 'dash.brightness': 80 } },
      { atMs: 5 },
    );
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    const queued = await qPromise;
    let settled: unknown = 'pending';
    const applied = queued.applied({ timeoutMs: 2_000 }).then(
      (o) => (settled = o),
      (e: unknown) => (settled = e),
    );

    // Advance to runUntil(5) and pause at 5 ms: Dashboard applied at 5 ms, Engine still queued for 10 ms!
    await deliver(
      {
        type: 'operation',
        run_id: '1',
        seq: 1,
        state: 'queued',
        done: false,
        peers: {
          Dashboard: { state: 'applied', applied_at_ms: 5, late: false, reason: null },
          Engine: { state: 'queued', applied_at_ms: null, late: false, reason: null },
        },
      },
      {
        type: 'event',
        run_id: '1',
        event: { event: 'time', seq: 2, t_ms: 5, sim_ms: 5, actual_speed: 1 },
      },
      {
        type: 'event',
        run_id: '1',
        event: { event: 'state', t_ms: 5, ...makeState(3, { paused: true, paused_at_ms: 5 }) },
      },
    );

    // Paused at 5 ms while healthy and Engine connected: watchdog MUST stay suspended indefinitely!
    await vi.advanceTimersByTimeAsync(120_000);
    expect(settled).toBe('pending');

    // Also verify pause AT due (10 ms) stays suspended while healthy & connected (§2.1 F1 rule 2 > rule 3)
    await deliver(
      {
        type: 'event',
        run_id: '1',
        event: { event: 'time', seq: 4, t_ms: 10, sim_ms: 10, actual_speed: 1 },
      },
      {
        type: 'event',
        run_id: '1',
        event: { event: 'state', t_ms: 10, ...makeState(5, { paused: true, paused_at_ms: 10 }) },
      },
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe('pending');

    // Resume at 10 ms: step [10, 20) is in liveness until sim_ms passes duePass = 20 ms, then enters armed-due and
    // never resets on further simMs progress!
    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'state', t_ms: 11, ...makeState(6, { paused: false, paused_at_ms: null }) },
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe('pending');
    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'time', seq: 7, t_ms: 20, sim_ms: 20, actual_speed: 1 },
    });
    await vi.advanceTimersByTimeAsync(1_200);
    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'time', seq: 8, t_ms: 30, sim_ms: 30, actual_speed: 1 },
    });
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(800);
    await applied;
    expect(settled).toBeInstanceOf(WriteError);
    expect(settled).toMatchObject({ kind: 'no-answer' });
  });

  it('scales liveness and armed-due with targetStepMs/speed without inflating timeoutMs/speed, and handles late:apply and coarse time_step_ms', async () => {
    const { client, http, deliver } = setup();
    const slowCheck = {
      ...multiRateCheck,
      participants: [
        ...multiRateCheck.participants,
        {
          name: 'SlowECU',
          role: 'ecu',
          enabled: true,
          manual: false,
          step_ms: 50,
          variables: [],
        },
      ],
    };
    const slowVars = {
      ...multiPeersVariables(),
      peers: [
        ...multiPeersVariables().peers,
        {
          name: 'SlowECU',
          connected: true,
          step0_eligible: true,
          incarnation: 'inc-SlowECU',
          connection_id: 1,
          variables: [
            {
              name: 'slow.in',
              type: 'real',
              role: 'input',
              writable: true,
              builtin: false,
              availability: 'active',
              unit: '',
              min: null,
              max: null,
              step: null,
              description: '',
              enum: null,
            },
          ],
        },
      ],
    };
    await deliver(
      {
        type: 'hello',
        vehicle_sil_gui: 7,
        version: '0.1.0',
        instance: 'inst-1',
        runtime: defaultRuntime,
        allowed: serverAllowed(1, alreadyRunning),
        session: {
          id: '1',
          state: 'running',
          launcher: {
            mode: 'cold',
            pid: 10,
            running: true,
            process_alive: true,
            exit_code: null,
            signal: null,
            silent_s: null,
          },
          stop: 'none',
          allowed: serverAllowed(1, alreadyRunning),
          timeline_url: null,
          intent: { start_paused: false },
          phase: 'running',
          speed: 0.02,
          check: slowCheck,
          time: { sim_ms: 0, actual_speed: 0.02 },
          launcher_state: makeState(1, { paused: false, speed: 0.02 }),
          variables: slowVars,
        },
        replay: null,
      },
      { type: 'synced', run_id: '1', last_seq: 1 },
    );

    // 1) At 0.02x with Engine (step 10 ms), effectiveMs = max(10_000, ceil((10/0.02)*2)+2000 = 3_000) = 10_000 ms
    //    (NOT inflated to 500_000 ms via timeoutMs / speed!).
    const qDeadlock = client.variables.enqueue(
      { Engine: { 'engine.demand': 40 } },
      { atMs: 1000, timeoutMs: 10_000 },
    );
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    const q1 = await qDeadlock;
    let state1: unknown = 'pending';
    const p1 = q1.applied().then(
      (o) => (state1 = o),
      (e: unknown) => (state1 = e),
    );
    await vi.advanceTimersByTimeAsync(9_999);
    expect(state1).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await p1;
    expect(state1).toMatchObject({ kind: 'no-answer' });

    // 2) At 0.001x multi-rate (Dashboard 5 ms + SlowECU 50 ms) with atMs: 50 and { atMs: 0, late: 'apply' } at sim_ms=10:
    //    effectiveMs = max(10_000, ceil((50/0.001)*2) + 2000) = 102_000 ms; duePass = 50 + 50 = 100 ms.
    await deliver(
      {
        type: 'event',
        run_id: '1',
        event: { event: 'time', seq: 2, t_ms: 10_000, sim_ms: 10, actual_speed: 0.001 },
      },
      {
        type: 'event',
        run_id: '1',
        event: { event: 'state', t_ms: 10_000, ...makeState(3, { paused: false, speed: 0.001 }) },
      },
    );
    const qMulti = client.variables.enqueue(
      { Dashboard: { 'dash.brightness': 50 }, SlowECU: { 'slow.in': 7 } },
      { atMs: 50, timeoutMs: 10_000 },
    );
    const qLateApply = client.variables.enqueue(
      { SlowECU: { 'slow.in': 9 } },
      { atMs: 0, late: 'apply', timeoutMs: 10_000 },
    );
    http.requests[0].flush({ run_id: '1', operation: 2 });
    http.requests[1].flush({ run_id: '1', operation: 3 });
    http.requests.splice(0, 2);
    const [qm, ql] = await Promise.all([qMulti, qLateApply]);
    let outMulti: unknown = 'pending';
    let outLate: unknown = 'pending';
    const pm = qm.applied().then(
      (o) => (outMulti = o),
      (e: unknown) => (outMulti = e),
    );
    const pl = ql.applied().then(
      (o) => (outLate = o),
      (e: unknown) => (outLate = e),
    );

    // Advance 10 ms ticks up to sim_ms = 55 ms (45 s wall time): Dashboard applied at 50 ms, SlowECU still running [50, 100)!
    for (const sim of [20, 30, 40, 50, 55]) {
      await vi.advanceTimersByTimeAsync(sim === 55 ? 5_000 : 10_000);
      await deliver({
        type: 'event',
        run_id: '1',
        event: { event: 'time', seq: sim, t_ms: sim * 1000, sim_ms: sim, actual_speed: 0.001 },
      });
      if (sim === 50) {
        await deliver({
          type: 'operation',
          run_id: '1',
          seq: 2,
          state: 'queued',
          done: false,
          peers: {
            Dashboard: { state: 'applied', applied_at_ms: 50, late: false, reason: null },
            SlowECU: { state: 'queued', applied_at_ms: null, late: false, reason: null },
          },
        });
      }
    }
    // Wait another 40 s inside [50, 100) before SlowECU's step_end at 100 ms -> MUST NOT false-timeout!
    await vi.advanceTimersByTimeAsync(40_000);
    expect(outMulti).toBe('pending');
    expect(outLate).toBe('pending');

    await deliver(
      {
        type: 'operation',
        run_id: '1',
        seq: 2,
        state: 'applied',
        done: true,
        peers: {
          Dashboard: { state: 'applied', applied_at_ms: 50, late: false, reason: null },
          SlowECU: { state: 'applied', applied_at_ms: 50, late: false, reason: null },
        },
      },
      {
        type: 'operation',
        run_id: '1',
        seq: 3,
        state: 'applied',
        done: true,
        peers: {
          SlowECU: { state: 'applied', applied_at_ms: 50, late: true, reason: null },
        },
      },
    );
    await Promise.all([pm, pl]);
    expect(outMulti).toMatchObject({ seq: 2, state: 'applied' });
    expect(outLate).toMatchObject({ seq: 3, state: 'applied' });

    // 3) Mid-flight speed switch in armed-due preserves fractional dueUsed without resetting on simMs progress.
    const qDue = client.variables.enqueue(
      { SlowECU: { 'slow.in': 11 } },
      { atMs: 50, timeoutMs: 2_000 },
    );
    http.expectOne('api/write').flush({ run_id: '1', operation: 4 });
    const q4 = await qDue;
    let outDue: unknown = 'pending';
    const p4 = q4.applied().then(
      (o) => (outDue = o),
      (e: unknown) => (outDue = e),
    );
    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'time', seq: 110, t_ms: 160_000, sim_ms: 160, actual_speed: 0.001 },
    });
    // At 0.001x, armed-due effectiveMs = 102_000 ms; consume ~50% of budget, then switch speed 0.001 -> 1.
    // Works identically whether event(state) flushes immediately on microtask or at BATCH_MS.
    await vi.advanceTimersByTimeAsync(51_000 - BATCH_MS);
    expect(outDue).toBe('pending');
    const switchStart = Date.now();
    let switchedAt: number | null = null;
    const stopSwitchProbe = client.session.session.subscribe((s) => {
      if (switchedAt === null && s?.launcherState?.speed === 1) {
        switchedAt = Date.now();
      }
    });
    await deliver(
      {
        type: 'event',
        run_id: '1',
        event: { event: 'state', t_ms: 211_000, ...makeState(115, { paused: false, speed: 1 }) },
      },
      {
        type: 'event',
        run_id: '1',
        event: { event: 'time', seq: 120, t_ms: 211_000, sim_ms: 170, actual_speed: 1 },
      },
    );
    stopSwitchProbe();
    const slowElapsed = 51_000 - BATCH_MS + ((switchedAt ?? Date.now()) - switchStart);
    const fastElapsedInDeliver = Date.now() - (switchedAt ?? Date.now());
    const remainingMs = Math.ceil((1 - slowElapsed / 102_000) * 2_000 - fastElapsedInDeliver);
    // Remaining ~50% of 2_000 ms (and simMs progress 110 -> 120 did NOT reset dueUsed!).
    await vi.advanceTimersByTimeAsync(remainingMs - 1);
    expect(outDue).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await p4;
    expect(outDue).toMatchObject({ kind: 'no-answer' });

    // 4) Coarse controller time_step_ms (5000 ms) > participant.step_ms (10 ms) uses targetStepMs = 5000 ms.
    await deliver(
      {
        type: 'hello',
        vehicle_sil_gui: 7,
        version: '0.1.0',
        instance: 'inst-1',
        runtime: defaultRuntime,
        allowed: serverAllowed(1, alreadyRunning),
        session: {
          id: '2',
          state: 'running',
          launcher: {
            mode: 'cold',
            pid: 11,
            running: true,
            process_alive: true,
            exit_code: null,
            signal: null,
            silent_s: null,
          },
          stop: 'none',
          allowed: serverAllowed(1, alreadyRunning),
          timeline_url: null,
          intent: { start_paused: false },
          phase: 'running',
          speed: 0.5,
          check: {
            ...multiRateCheck,
            time_step_ms: 5000,
            participants: [
              {
                name: 'Engine',
                role: 'ecu',
                enabled: true,
                manual: false,
                step_ms: 10,
                variables: [],
              },
            ],
          },
          time: { sim_ms: 0, actual_speed: 0.5 },
          launcher_state: makeState(1, { paused: false, speed: 0.5 }),
          variables: multiPeersVariables(),
        },
        replay: null,
      },
      { type: 'synced', run_id: '2', last_seq: 1 },
    );
    // At speed 0.5 and targetStepMs = 5000, effectiveMs = max(2_000, ceil((5000/0.5)*2) + 2000) = 22_000 ms.
    const qCoarse = client.variables.enqueue(
      { Engine: { 'engine.demand': 15 } },
      { timeoutMs: 2_000 },
    );
    http.expectOne('api/write').flush({ run_id: '2', operation: 1 });
    const qc = await qCoarse;
    let outCoarse: unknown = 'pending';
    const pc = qc.applied().then(
      (o) => (outCoarse = o),
      (e: unknown) => (outCoarse = e),
    );
    await vi.advanceTimersByTimeAsync(9_500);
    expect(outCoarse).toBe('pending');
    await deliver(operation(1, 'applied', true, { applied_at_ms: 5000 }, 2));
    await pc;
    expect(outCoarse).toMatchObject({ seq: 1, state: 'applied' });
  });

  it('bounds armed-unhealthy across ECU disconnect while paused, flapping health, and stuck non-sync', async () => {
    const { client, http, socket, deliver } = setup();
    await deliver(...syncedRunHello('1', makeState(1, { paused: true, paused_at_ms: 0 }), 0));

    // 1) ECU disconnect while paused -> exits suspended into armed-unhealthy and rejects within timeoutMs
    const q1Promise = client.variables.enqueue({ Engine: { 'engine.demand': 10 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    const q1 = await q1Promise;
    let out1: unknown = 'pending';
    const p1 = q1.applied({ timeoutMs: 3_000 }).then(
      (o) => (out1 = o),
      (e: unknown) => (out1 = e),
    );
    await vi.advanceTimersByTimeAsync(20_000); // suspended while healthy & paused
    expect(out1).toBe('pending');

    await deliver({
      type: 'variables',
      run_id: '1',
      variables: multiPeersVariables(false, true),
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(out1).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await p1;
    expect(out1).toMatchObject({ kind: 'no-answer' });

    // Reconnect Engine and test flapping health (4s unhealthy -> 30s healthy paused -> 4s unhealthy -> 30s healthy -> 2s unhealthy)
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: multiPeersVariables(true, true),
    });
    const q2Promise = client.variables.enqueue({ Engine: { 'engine.demand': 20 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 2 });
    const q2 = await q2Promise;
    let out2: unknown = 'pending';
    const p2 = q2.applied({ timeoutMs: 10_000 }).then(
      (o) => (out2 = o),
      (e: unknown) => (out2 = e),
    );

    // Flap 1: 4_000 ms unhealthy via resync (without synced)
    await deliver({ type: 'resync' });
    await vi.advanceTimersByTimeAsync(4_000 - BATCH_MS);
    expect(out2).toBe('pending');
    await deliver(...syncedRunHello('1', makeState(2, { paused: true, paused_at_ms: 0 }), 0));
    await vi.advanceTimersByTimeAsync(30_000); // suspended while healthy
    expect(out2).toBe('pending');

    // Flap 2: another 4_000 ms unhealthy via ECU disconnect (cumulative ~8_000 ms; socket drop is tested separately under S-2)
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: multiPeersVariables(false, true),
    });
    await vi.advanceTimersByTimeAsync(4_000 - BATCH_MS);
    expect(out2).toBe('pending');
    await deliver({
      type: 'variables',
      run_id: '1',
      variables: multiPeersVariables(true, true),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(out2).toBe('pending');

    // Flap 3: remaining ~2_000 ms unhealthy -> MUST reject instead of resetting to 10_000 ms!
    await deliver({ type: 'resync' });
    await vi.advanceTimersByTimeAsync(2_100);
    await p2;
    expect(out2).toMatchObject({ kind: 'no-answer' });

    // S-2: socket().fail() immediately settles queued writes with disconnected/no-answer instead of waiting in armed-unhealthy
    await deliver(...syncedRunHello('1', makeState(3, { paused: true, paused_at_ms: 0 }), 0));
    const q3Promise = client.variables.enqueue({ Engine: { 'engine.demand': 30 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 3 });
    const q3 = await q3Promise;
    const p3 = q3.applied({ timeoutMs: 10_000 }).catch((e: unknown) => e);
    socket().fail();
    expect(await p3).toMatchObject({
      kind: 'no-answer',
      code: 'disconnected',
      operation: { run_id: '1', seq: 3 },
    });
  });

  it('supports AbortSignal before dispatch, during HTTP dispatch, and during applied()', async () => {
    const { client, http, deliver } = setup();
    await deliver(...syncedRunHello('1', makeState(1, { paused: true, paused_at_ms: 0 }), 0));

    // Pre-aborted before enqueue
    const pre = new AbortController();
    pre.abort();
    await expect(
      client.variables.enqueue({ Engine: { 'engine.demand': 1 } }, { signal: pre.signal }),
    ).rejects.toMatchObject({ kind: 'refused', code: 'aborted' });
    http.expectNone('api/write');

    // Aborted while HTTP POST api/write is in flight
    const midHttp = new AbortController();
    const enqMid = client.variables.enqueue(
      { Engine: { 'engine.demand': 2 } },
      { signal: midHttp.signal },
    );
    const reqMid = http.expectOne('api/write');
    midHttp.abort();
    reqMid.fail(new HttpError(0, 'aborted', null));
    await expect(enqMid).rejects.toMatchObject({ kind: 'no-answer', code: 'aborted' });

    // Aborted while waiting on queued.applied()
    const midWait = new AbortController();
    const qPromise = client.variables.enqueue({ Engine: { 'engine.demand': 3 } });
    http.expectOne('api/write').flush({ run_id: '1', operation: 9 });
    const queued = await qPromise;
    await deliver(operation(9, 'queued', false));
    const applied = queued.applied({ signal: midWait.signal });
    midWait.abort();
    await expect(applied).rejects.toMatchObject({
      kind: 'no-answer',
      code: 'aborted',
      operation: { seq: 9, state: 'queued' },
    });

    // Explicit queued.applied() with no signal MUST NOT inherit enqueue()'s signal!
    const enqOnly = new AbortController();
    const qNoInheritPromise = client.variables.enqueue(
      { Engine: { 'engine.demand': 4 } },
      { signal: enqOnly.signal },
    );
    http.expectOne('api/write').flush({ run_id: '1', operation: 10 });
    const qNoInherit = await qNoInheritPromise;
    enqOnly.abort();
    let plainApplied: unknown = 'pending';
    const plainWait = qNoInherit.applied().then(
      (o) => (plainApplied = o),
      (e: unknown) => (plainApplied = e),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(plainApplied).toBe('pending');
    await deliver(operation(10, 'applied', true, { applied_at_ms: 10 }));
    await plainWait;
    expect(plainApplied).toMatchObject({ seq: 10, state: 'applied' });
  });

  it('exits suspended during in-flight step()/runUntil() (onItsWay or paused_at_ms: null) so hung ECUs time out', async () => {
    const { client, http, deliver } = setup();
    await deliver(
      ...syncedRunHello(
        '1',
        makeState(1, { phase: 'waiting', paused: true, holding: true, paused_at_ms: null }),
        null,
      ),
    );

    // 1) step(10) accepted while holding: command arrives before state update -> onItsWay === true -> liveness catches hang!
    const q1p = client.variables.enqueue({ Engine: { 'engine.demand': 42 } }, { timeoutMs: 5_000 });
    http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
    const q1 = await q1p;
    let out1: unknown = 'pending';
    const p1 = q1.applied().then(
      (o) => (out1 = o),
      (e: unknown) => (out1 = e),
    );
    await vi.advanceTimersByTimeAsync(60_000); // suspended while holding before step
    expect(out1).toBe('pending');

    await deliver({
      type: 'event',
      run_id: '1',
      event: {
        event: 'command',
        seq: 2,
        t_ms: 10,
        command: 'step',
        id: 1,
        accepted: true,
        ms: 10,
        at_ms: 10,
      },
    });
    await vi.advanceTimersByTimeAsync(5_000 - BATCH_MS - 1);
    expect(out1).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await p1;
    expect(out1).toMatchObject({ kind: 'no-answer' });

    // 2) state { holding: false, paused: true, paused_at_ms: null } (released holding, not yet standing) -> liveness catches hang!
    await deliver(
      ...syncedRunHello(
        '2',
        makeState(1, { phase: 'running', paused: true, holding: false, paused_at_ms: null }),
        0,
      ),
    );
    const q2p = client.variables.enqueue({ Engine: { 'engine.demand': 43 } }, { timeoutMs: 4_000 });
    http.expectOne('api/write').flush({ run_id: '2', operation: 1 });
    const q2 = await q2p;
    let out2: unknown = 'pending';
    const p2 = q2.applied().then(
      (o) => (out2 = o),
      (e: unknown) => (out2 = e),
    );
    await vi.advanceTimersByTimeAsync(4_000);
    await p2;
    expect(out2).toMatchObject({ kind: 'no-answer' });
  });

  it('validates atMs, late, keepalive, signal, sub-ms timeoutMs, and preserves multi-ECU settled peers across OPERATIONS_KEPT eviction', async () => {
    const { client, http, deliver } = setup();
    await deliver(...syncedRunHello('1', makeState(1, { paused: true, paused_at_ms: 0 }), 0));

    for (const badOpts of [
      { atMs: Number.NaN },
      { atMs: Number.POSITIVE_INFINITY },
      { atMs: Number.NEGATIVE_INFINITY },
      { atMs: -1 },
      { atMs: '10' as unknown as number },
      { late: 'never' as unknown as 'reject' },
      { late: null as unknown as 'reject' },
      { keepalive: 1 as unknown as boolean },
      { signal: {} as unknown as AbortSignal },
      { signal: { aborted: false } as unknown as AbortSignal },
    ]) {
      await expect(
        client.variables.enqueue({ Engine: { 'engine.demand': 1 } }, badOpts),
      ).rejects.toMatchObject({ kind: 'refused', code: 'invalid-argument' });
    }
    http.expectNone('api/write');

    // Multi-ECU write: Dashboard settles early ('applied' in op 1, 'late' in op 2), then disconnects while paused,
    // and 64 other operations evict ops 1 & 2 from operationsValue -> neither falsely enters armed-unhealthy!
    const qAppliedPeer = client.variables.enqueue({
      Engine: { 'engine.demand': 10 },
      Dashboard: { 'dash.brightness': 20 },
    });
    const qLatePeer = client.variables.enqueue({
      Engine: { 'engine.demand': 15 },
      Dashboard: { 'dash.brightness': 25 },
    });
    http.requests[0].flush({ run_id: '1', operation: 1 });
    http.requests[1].flush({ run_id: '1', operation: 2 });
    http.requests.splice(0, 2);
    const [qa, ql] = await Promise.all([qAppliedPeer, qLatePeer]);

    await deliver(
      {
        type: 'operation',
        run_id: '1',
        seq: 1,
        state: 'queued',
        done: false,
        peers: {
          Dashboard: { state: 'applied', applied_at_ms: 0, late: false, reason: null },
          Engine: { state: 'queued', applied_at_ms: null, late: false, reason: null },
        },
      },
      {
        type: 'operation',
        run_id: '1',
        seq: 2,
        state: 'queued',
        done: false,
        peers: {
          Dashboard: { state: 'late', applied_at_ms: null, late: false, reason: 'missed' },
          Engine: { state: 'queued', applied_at_ms: null, late: false, reason: null },
        },
      },
    );

    let stateA: unknown = 'pending';
    let stateL: unknown = 'pending';
    const pa = qa.applied({ timeoutMs: 3_000 }).then(
      (o) => (stateA = o),
      (e: unknown) => (stateA = e),
    );
    const pl = ql.applied({ timeoutMs: 3_000 }).then(
      (o) => (stateL = o),
      (e: unknown) => (stateL = e),
    );

    // Evict seq 1 & 2 with 70 completed operations, then disconnect already-settled Dashboard while Engine stays paused!
    const flood = Array.from({ length: OPERATIONS_KEPT + 6 }, (_, i) =>
      operation(100 + i, 'applied', true),
    );
    await deliver(...flood, {
      type: 'variables',
      run_id: '1',
      variables: multiPeersVariables(true, false),
    });
    expect(client.variables.operations.get().some((o) => o.seq <= 2)).toBe(false);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(stateA).toBe('pending');
    expect(stateL).toBe('pending');

    // Also validate waitOptions signal & sub-ms timeoutMs > 0 (0.5 ms arms 1 ms timer rather than synchronous 0 ms reject)
    await expect(qa.applied({ signal: {} as unknown as AbortSignal })).rejects.toMatchObject({
      kind: 'refused',
      code: 'invalid-argument',
    });

    await deliver({
      type: 'event',
      run_id: '1',
      event: { event: 'state', t_ms: 50, ...makeState(10, { paused: false, paused_at_ms: null }) },
    });
    let subMsSettled = false;
    const subMsPromise = qa.applied({ timeoutMs: 0.5 }).catch((e: unknown) => {
      subMsSettled = true;
      return e;
    });
    await Promise.resolve();
    expect(subMsSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const subMsErr = await subMsPromise;
    expect(subMsErr).toMatchObject({
      kind: 'no-answer',
      operation: { seq: 1, state: 'queued' },
    });

    // Settle ops 1 & 2 deterministically
    await deliver(
      {
        type: 'operation',
        run_id: '1',
        seq: 1,
        state: 'applied',
        done: true,
        peers: {
          Dashboard: { state: 'applied', applied_at_ms: 0, late: false, reason: null },
          Engine: { state: 'applied', applied_at_ms: 10, late: false, reason: null },
        },
      },
      {
        type: 'operation',
        run_id: '1',
        seq: 2,
        state: 'mixed',
        done: true,
        peers: {
          Dashboard: { state: 'late', applied_at_ms: null, late: false, reason: 'missed' },
          Engine: { state: 'applied', applied_at_ms: 10, late: false, reason: null },
        },
      },
    );
    await Promise.all([pa, pl]);
    expect(stateA).toMatchObject({ seq: 1, state: 'applied' });
    expect(stateL).toMatchObject({ kind: 'failed', code: 'mixed' });
  });

  it('ignores holding values and rotated/inactive watch_ids in pausedByWatchId and parses optional holding', async () => {
    const parsedHold = readServerMessage({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 0,
      paused: true,
      holding: true,
      peers: {},
    });
    expect(parsedHold).toEqual({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 0,
      paused: true,
      holding: true,
      peers: {},
    });
    const parsedPostStep0 = readServerMessage({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 0,
      paused: true,
      peers: {},
    });
    expect(parsedPostStep0).toEqual({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 0,
      paused: true,
      peers: {},
    });
    expect('holding' in (parsedPostStep0 ?? {})).toBe(false);

    // Direct WatchRegistry check: late frames for rotated-out watch_id must not accumulate dead entries.
    const sentMsgs: unknown[] = [];
    const reg = new WatchRegistry({
      send: (m) => sentMsgs.push(m),
      onError: () => undefined,
      limits: () => ({}),
      defaultWatchPeriodMs: 100,
      clearProblem: () => undefined,
    });
    const w1 = reg.watch([ENGINE], { periodMs: 100 });
    await Promise.resolve();
    const w2 = reg.watch([SPEED], { periodMs: 100 });
    await Promise.resolve();
    // Bucket rotated from id=1 to id=2.
    expect(
      sentMsgs.some(
        (m) =>
          (m as { type?: string; id?: number }).type === 'unwatch' &&
          (m as { id?: number }).id === 1,
      ),
    ).toBe(true);

    const touched = new Set<string>();
    // 1. Late in-flight frame for dead watch_id=1 must not re-insert id=1 into pausedByWatchId.
    reg.takeValues(
      { type: 'values', watch_id: 1, run_id: '1', sim_ms: 50, paused: true, peers: {} },
      touched,
      () => undefined,
    );
    const pausedMap = (reg as unknown as { pausedByWatchId: Map<number, unknown> }).pausedByWatchId;
    expect(pausedMap.size).toBe(0);
    expect(reg.pausedSettlementFor(SPEED)).toBeNull();

    // 2. Holding frame for active watch_id=2 must not populate pausedByWatchId.
    reg.takeValues(
      {
        type: 'values',
        watch_id: 2,
        run_id: '1',
        sim_ms: 0,
        paused: true,
        holding: true,
        peers: {},
      },
      touched,
      () => undefined,
    );
    expect(pausedMap.size).toBe(0);
    expect(reg.pausedSettlementFor(SPEED)).toBeNull();

    // 3. Post-step-0 frame (holding omitted) for active watch_id=2 populates pausedByWatchId.
    reg.takeValues(
      { type: 'values', watch_id: 2, run_id: '1', sim_ms: 0, paused: true, peers: {} },
      touched,
      () => undefined,
    );
    expect(pausedMap.size).toBe(1);
    expect(reg.pausedSettlementFor(SPEED)).toMatchObject({ simMs: 0 });

    // 4. Holding frame arriving afterwards clears pausedByWatchId for active watch_id=2.
    reg.takeValues(
      {
        type: 'values',
        watch_id: 2,
        run_id: '1',
        sim_ms: 0,
        paused: true,
        holding: true,
        peers: {},
      },
      touched,
      () => undefined,
    );
    expect(pausedMap.size).toBe(0);

    // 5. Via full client, pausedSettlementFor stays null for holding: true frames and sets for non-holding frames.
    const { client, deliver } = setup();
    await deliver(hello('1', ready()), { type: 'synced', run_id: '1', last_seq: null });
    const cw = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await deliver({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 0,
      paused: true,
      holding: true,
      peers: {},
    });
    expect(pausedSettlementFor(client.variables, ENGINE)).toBeNull();
    await deliver({
      type: 'values',
      watch_id: 1,
      run_id: '1',
      sim_ms: 0,
      paused: true,
      peers: engine(0, 12),
    });
    expect(pausedSettlementFor(client.variables, ENGINE)).toMatchObject({ simMs: 0 });

    cw.close();
    w1.close();
    w2.close();
  });

  describe('PR3b X3: generation-L correlation, 6 H/W/R permutations, 64-op eviction immunity, and RC-05 error normalization', () => {
    it('enforces all 6 H/W/R permutations with immediate WS-disconnect unknown and zero reconnect resurrection', async () => {
      // 1. H -> W -> R: settles applied before R; R is no-op and never reverts
      {
        const { client, http, socket, deliver } = setup();
        await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });
        const enqP = client.variables.enqueue({ Engine: { 'engine.demand': 10 } });
        http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
        const q = await enqP;
        const appP = q.applied();
        await deliver(operation(1, 'applied', true, { applied_at_ms: 15 }));
        await expect(appP).resolves.toMatchObject({ seq: 1, state: 'applied' });
        socket().fail();
        await vi.advanceTimersByTimeAsync(500);
        socket().open();
        await deliver(hello(1, ready([listed(1, 'applied', true)])));
        await expect(q.applied()).resolves.toMatchObject({ seq: 1, state: 'applied' });
        client.close();
      }

      // 2. H -> R -> W: R immediately settles disconnected/unknown with seq=1; L' W updates operations list only
      {
        const { client, http, socket, deliver } = setup();
        await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });
        const enqP = client.variables.enqueue({ Engine: { 'engine.demand': 10 } });
        http.expectOne('api/write').flush({ run_id: '1', operation: 1 });
        const q = await enqP;
        const appResult = q.applied().catch((e: unknown) => e);
        socket().fail();
        const err = (await appResult) as WriteError;
        expect(err).toBeInstanceOf(WriteError);
        expect(err).toMatchObject({
          kind: 'no-answer',
          code: 'disconnected',
          operation: { run_id: '1', seq: 1 },
        });
        await vi.advanceTimersByTimeAsync(500);
        socket().open();
        await deliver(hello(1, ready([listed(1, 'applied', true)])));
        await deliver(operation(1, 'applied', true, { applied_at_ms: 20 }));
        expect(client.variables.operations.get().find((o) => o.seq === 1)?.state).toBe('applied');
        // Never resurrects already-settled tracker
        await expect(q.applied()).rejects.toMatchObject({
          kind: 'no-answer',
          code: 'disconnected',
          operation: { run_id: '1', seq: 1 },
        });
        client.close();
      }

      // 3. W -> H -> R: same-L pre-arrived done settles directly on H; R is no-op
      {
        const { client, http, socket, deliver } = setup();
        await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });
        const enqP = client.variables.enqueue({ Engine: { 'engine.demand': 10 } });
        const req = http.expectOne('api/write');
        await deliver(operation(2, 'applied', true, { applied_at_ms: 25 }));
        req.flush({ run_id: '1', operation: 2 });
        const q = await enqP;
        await expect(q.applied()).resolves.toMatchObject({ seq: 2, state: 'applied' });
        socket().fail();
        await vi.advanceTimersByTimeAsync(500);
        await expect(q.applied()).resolves.toMatchObject({ seq: 2, state: 'applied' });
        client.close();
      }

      // 4. W -> R -> H: R clears preArrivedOps and settles flight disconnected; late H never joins old W
      {
        const { client, http, socket, deliver } = setup();
        await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });
        const enqResult = client.variables
          .enqueue({ Engine: { 'engine.demand': 10 } })
          .catch((e: unknown) => e);
        const req = http.expectOne('api/write');
        await deliver(operation(3, 'applied', true, { applied_at_ms: 30 }));
        socket().fail();
        expect(await enqResult).toMatchObject({ kind: 'no-answer', code: 'disconnected' });
        await vi.advanceTimersByTimeAsync(500);
        socket().open();
        await deliver(hello(1, ready([listed(3, 'applied', true)])));
        req.flush({ run_id: '1', operation: 3 });
        await vi.advanceTimersByTimeAsync(0);
        client.close();
      }

      // 5. R -> H -> W: R immediately settles flight disconnected; late H and L' W never join
      {
        const { client, http, socket, deliver } = setup();
        await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });
        const enqResult = client.variables
          .enqueue({ Engine: { 'engine.demand': 10 } })
          .catch((e: unknown) => e);
        const req = http.expectOne('api/write');
        socket().fail();
        expect(await enqResult).toMatchObject({ kind: 'no-answer', code: 'disconnected' });
        await vi.advanceTimersByTimeAsync(500);
        socket().open();
        await deliver(hello(1, ready()));
        req.flush({ run_id: '1', operation: 4 });
        await deliver(operation(4, 'applied', true, { applied_at_ms: 40 }));
        client.close();
      }

      // 6. R -> W -> H: R settles flight disconnected; L' W and late H never join
      {
        const { client, http, socket, deliver } = setup();
        await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });
        const enqResult = client.variables
          .enqueue({ Engine: { 'engine.demand': 10 } })
          .catch((e: unknown) => e);
        const req = http.expectOne('api/write');
        socket().fail();
        expect(await enqResult).toMatchObject({ kind: 'no-answer', code: 'disconnected' });
        await vi.advanceTimersByTimeAsync(500);
        socket().open();
        await deliver(hello(1, ready()));
        await deliver(operation(5, 'applied', true, { applied_at_ms: 50 }));
        req.flush({ run_id: '1', operation: 5 });
        await vi.advanceTimersByTimeAsync(0);
        client.close();
      }
    });

    it('rejects HTTP 200 on linkEpoch L mismatch in WriteTracker even without link-epoch subscription callback (Mutant 3b-1 target)', async () => {
      const http = new FakeHttp();
      let linkEpoch = 1;
      const ops: import('./variables').OperationView[] = [];
      const tracker = new WriteTracker({
        http: http.transport,
        onError: (err) => {
          throw err;
        },
        clock: undefined,
        getState: () => ({
          ...NO_VARIABLES,
          run_id: '1',
          status: 'ready',
          peers: [
            {
              name: 'Engine',
              connected: true,
              step0_eligible: true,
              incarnation: 'inc-Engine',
              connection_id: 1,
              variables: [],
            },
          ],
        }),
        getOperations: () => ops,
        getInstanceId: () => 'inst-1',
        getEpoch: () => 1,
        getLastValuesSimMs: () => 0,
        getLinkEpoch: () => linkEpoch,
      });

      const enqP = tracker.enqueue({ Engine: { 'engine.demand': 10 } }).catch((e: unknown) => e);
      const req = http.expectOne('api/write');
      // Link epoch advances to L'=2 and W arrives on L' before late HTTP 200 from L=1 returns
      linkEpoch = 2;
      ops.push({
        run_id: '1',
        seq: 11,
        state: 'applied',
        done: true,
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 10,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
        },
      });
      req.flush({ run_id: '1', operation: 11 });
      const err = (await enqP) as WriteError;
      expect(err).toBeInstanceOf(WriteError);
      expect(err).toMatchObject({
        kind: 'no-answer',
        code: 'disconnected',
        operation: { run_id: '1', seq: 11 },
      });
      tracker.dispose();
    });

    it('protects same-L pre-arrived operations from 64-entry ring eviction while inFlight > 0', async () => {
      const { client, http, deliver } = setup();
      await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });
      const enqP = client.variables.enqueue({ Engine: { 'engine.demand': 55 } });
      const req = http.expectOne('api/write');

      // Operation 100 completes before HTTP 200, then 65 newer operations evict seq=100 from OPERATIONS_KEPT=64 ring
      await deliver(operation(100, 'applied', true, { applied_at_ms: 100 }));
      const flood = [];
      for (let s = 101; s <= 101 + OPERATIONS_KEPT; s++) {
        flood.push(operation(s, 'applied', true, { applied_at_ms: s }));
      }
      await deliver(...flood);
      expect(client.variables.operations.get().some((o) => o.seq === 100)).toBe(false);

      req.flush({ run_id: '1', operation: 100 });
      const q = await enqP;
      await expect(q.applied()).resolves.toMatchObject({ seq: 100, state: 'applied' });
      client.close();
    });

    it('normalizes numeric/object HTTP detail.operation, prioritizes mutated:true and 503 allowlist, preserves run-switch seq and close() op', async () => {
      const { client, http, deliver } = setup();
      await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });

      // 1. 504 with numeric detail.operation: 42
      const p504 = client.variables
        .enqueue({ Engine: { 'engine.demand': 1 } })
        .catch((e: unknown) => e);
      http.expectOne('api/write').flush(
        {
          error: {
            code: 'write-timeout',
            message: 'timed out',
            detail: { operation: 42, state: 'sent' },
          },
        },
        { status: 504, statusText: 'Gateway Timeout' },
      );
      expect(await p504).toMatchObject({
        kind: 'no-answer',
        code: 'write-timeout',
        operation: { run_id: '1', seq: 42, state: 'sent', done: false, peers: {} },
      });

      // 2. 409 with object detail.operation missing session/run_id -> filled from request run_id '1'
      const p409Obj = client.variables
        .enqueue({ Engine: { 'engine.demand': 2 } })
        .catch((e: unknown) => e);
      http.expectOne('api/write').flush(
        {
          error: {
            code: 'write-rejected',
            message: 'rejected',
            detail: {
              mutated: true,
              operation: {
                seq: 43,
                state: 'rejected',
                done: true,
                peers: {
                  Engine: { state: 'rejected', applied_writes: 1, failed_write: 1 },
                },
              },
            },
          },
        },
        { status: 409, statusText: 'Conflict' },
      );
      expect(await p409Obj).toMatchObject({
        kind: 'no-answer',
        code: 'write-rejected',
        operation: {
          run_id: '1',
          seq: 43,
          state: 'rejected',
          peers: { Engine: { state: 'rejected', applied_writes: 1, failed_write: 1 } },
        },
      });

      // 3. 503 non-allowlisted & 501 -> no-answer (not refused!)
      for (const [status, code] of [
        [503, 'service-unavailable'],
        [501, 'not-implemented'],
      ] as const) {
        const p = client.variables
          .enqueue({ Engine: { 'engine.demand': 3 } })
          .catch((e: unknown) => e);
        http
          .expectOne('api/write')
          .flush({ error: { code, message: 'err', detail: null } }, { status, statusText: '' });
        expect(await p).toMatchObject({ kind: 'no-answer', code });
      }

      // 4. HTTP 200 answered with mismatched run_id preserves seq: 77
      const pSwitch = client.variables
        .enqueue({ Engine: { 'engine.demand': 4 } })
        .catch((e: unknown) => e);
      http.expectOne('api/write').flush({ run_id: '2', operation: 77 });
      expect(await pSwitch).toMatchObject({
        kind: 'no-answer',
        operation: { run_id: '2', seq: 77, state: 'unknown', done: false, peers: {} },
      });

      // 5. client.close() preserves kind: 'closed' (not 'disconnected') AND known operation seq: 88
      const enqClose = client.variables.enqueue({ Engine: { 'engine.demand': 5 } });
      http.expectOne('api/write').flush({ run_id: '1', operation: 88 });
      const qClose = await enqClose;
      const appClose = qClose.applied().catch((e: unknown) => e);
      client.close();
      expect(await appClose).toMatchObject({
        kind: 'closed',
        operation: { run_id: '1', seq: 88 },
      });
    });

    it('C3B-B6: bounds preArrivedOps at 512 while inFlight > 0 while preserving >64-op correlation', async () => {
      const { client, http, deliver } = setup();
      await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });

      // Two HTTP writes in-flight simultaneously
      const pOld = client.variables.enqueue({ Engine: { 'engine.demand': 1 } });
      const reqOld = http.expectOne('api/write');
      const pMid = client.variables.enqueue({ Engine: { 'engine.demand': 2 } });
      const reqMid = http.expectOne('api/write');

      // Deliver 600 operations while both HTTP requests remain in flight (>64 ring buffer AND >512 cap)
      const ops = [];
      for (let seq = 1; seq <= 600; seq++) {
        ops.push(operation(seq, 'applied', true, { applied_at_ms: seq }));
      }
      await deliver(...ops);

      // seq: 100 is 500 ops behind head (> OPERATIONS_KEPT=64, within MAX_PRE_ARRIVED_OPS=512) -> settles immediately
      reqMid.flush({ run_id: '1', operation: 100 });
      const qMid = await pMid;
      await expect(qMid.applied({ timeoutMs: 50 })).resolves.toMatchObject({
        seq: 100,
        state: 'applied',
      });

      // seq: 1 is 599 ops behind head (> MAX_PRE_ARRIVED_OPS=512) -> evicted from preArrivedOps (does NOT settle instantaneously)
      reqOld.flush({ run_id: '1', operation: 1 });
      const qOld = await pOld;
      let oldSettled = false;
      const pOldApp = qOld.applied({ timeoutMs: 500 }).then(
        () => {
          oldSettled = true;
        },
        () => {
          oldSettled = true;
        },
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(oldSettled).toBe(false);

      client.close();
      await pOldApp;
    });

    it('C3B-OCD1 & C3B-N: WriteTracker classifies 503 shutting-down without detail as refused and non-HttpError post-send fallback as no-answer', async () => {
      const { client, http, deliver } = setup();
      await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });

      // 503 shutting-down with no detail (real GUI server not_closing()) -> refused
      const pShuttingDown = client.variables
        .enqueue({ Engine: { 'engine.demand': 1 } })
        .catch((e: unknown) => e);
      http
        .expectOne('api/write')
        .flush(
          { error: { code: 'shutting-down', message: 'the GUI server is stopping' } },
          { status: 503, statusText: 'Service Unavailable' },
        );
      expect(await pShuttingDown).toMatchObject({
        kind: 'refused',
        code: 'shutting-down',
      });

      // 503 shutting-down with mutated: true -> no-answer
      const pMutated = client.variables
        .enqueue({ Engine: { 'engine.demand': 2 } })
        .catch((e: unknown) => e);
      http.expectOne('api/write').flush(
        {
          error: {
            code: 'shutting-down',
            message: 'the GUI server is stopping',
            detail: { mutated: true },
          },
        },
        { status: 503, statusText: 'Service Unavailable' },
      );
      expect(await pMutated).toMatchObject({
        kind: 'no-answer',
        code: 'shutting-down',
      });

      // Non-HttpError transport callback after dispatch -> no-answer (not refused)
      const pNonHttp = client.variables
        .enqueue({ Engine: { 'engine.demand': 3 } })
        .catch((e: unknown) => e);
      http
        .expectOne('api/write')
        .fail(new Error('unexpected transport error') as unknown as HttpError);
      expect(await pNonHttp).toMatchObject({
        kind: 'no-answer',
      });
    });

    it('parses peer incarnation/connection_id strictly when present and refuses target-less or mismatched writes before transport', async () => {
      const { client, http, deliver } = setup();
      // Malformed incarnation / connection_id rejected strictly by readVariables.
      expect(() =>
        readVariables(
          {
            state: 'ready',
            reason: null,
            initial: { state: 'ready' },
            peers: [
              {
                name: 'Engine',
                connected: true,
                step0_eligible: true,
                incarnation: 42,
                connection_id: 1,
                variables: [],
              },
            ],
            peers_omitted: 0,
            variables_omitted: 0,
            operations: [],
            operations_from_seq: 0,
            operations_open_omitted: 0,
          },
          '1',
        ),
      ).toThrow(/incarnation/);
      expect(() =>
        readVariables(
          {
            state: 'ready',
            reason: null,
            initial: { state: 'ready' },
            peers: [
              {
                name: 'Engine',
                connected: true,
                step0_eligible: true,
                incarnation: 'inc-Engine',
                connection_id: -1,
                variables: [],
              },
            ],
            peers_omitted: 0,
            variables_omitted: 0,
            operations: [],
            operations_from_seq: 0,
            operations_open_omitted: 0,
          },
          '1',
        ),
      ).toThrow(/connection_id/);

      // Disconnected peer with connection_id: 0 is valid to parse, but refused for writing.
      await deliver(
        hello(1, {
          state: 'ready',
          reason: null,
          initial: { state: 'ready' },
          peers: [
            {
              name: 'Engine',
              connected: false,
              step0_eligible: true,
              incarnation: 'inc-Engine',
              connection_id: 0,
              variables: [],
            },
          ],
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
          operations_open_omitted: 0,
        }),
      );
      expect(client.variables.state.get().peers[0]).toMatchObject({
        name: 'Engine',
        incarnation: 'inc-Engine',
        connection_id: 0,
      });
      await expect(
        client.variables.enqueue({ Engine: { 'engine.demand': 10 } }),
      ).rejects.toMatchObject({ kind: 'refused', code: 'missing-target' });

      // Explicit target key mismatch or invalid values refused before transport.
      await expect(
        client.variables.enqueue(
          { Engine: { 'engine.demand': 10 } },
          { targets: { Other: { incarnation: 'inc-Other', connection_id: 1 } } },
        ),
      ).rejects.toMatchObject({ kind: 'refused', code: 'invalid-argument' });
      await expect(
        client.variables.enqueue(
          { Engine: { 'engine.demand': 10 } },
          { targets: { Engine: { incarnation: '', connection_id: 1 } } },
        ),
      ).rejects.toMatchObject({ kind: 'refused', code: 'invalid-argument' });
      await expect(
        client.variables.enqueue(
          { Engine: { 'engine.demand': 10 } },
          { targets: { Engine: { incarnation: 'inc-Engine', connection_id: 0 } } },
        ),
      ).rejects.toMatchObject({ kind: 'refused', code: 'invalid-argument' });
      http.expectNone('api/write');
    });
  });
});

describe('WatchRegistry reset unwatch and pure-shrink watch_id preservation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const TEMP = { peer: 'Engine', name: 'engine.temp' };
  const readyThreeVars = () =>
    makeVariablesSummary([
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 }),
          makeVarDef('engine.speed'),
          makeVarDef('engine.temp'),
        ],
      },
    ]);

  function createServerWatchTracker(maxWatches = 16) {
    const watches = new Map<number, unknown>();
    let processed = 0;
    const applyFrom = (
      messages: readonly unknown[],
      onReject?: (error: { type: 'error'; run_id: null; code: string; message: string }) => void,
    ) => {
      for (; processed < messages.length; processed++) {
        const msg = messages[processed] as { type?: string; id?: number };
        if (msg.type === 'watch' && typeof msg.id === 'number') {
          if (!watches.has(msg.id) && watches.size >= maxWatches) {
            onReject?.({
              type: 'error',
              run_id: null,
              code: 'too-many-watches',
              message: `a connection has at most ${maxWatches} watches`,
            });
            continue;
          }
          watches.set(msg.id, msg);
        } else if (msg.type === 'unwatch' && typeof msg.id === 'number') {
          watches.delete(msg.id);
        }
      }
    };
    return { watches, applyFrom };
  }

  it('unwatches deleted buckets across 17 consecutive same-socket hello(null) reset cycles without leaking server watch slots', async () => {
    const { client, sent, deliver } = setup();
    const server = createServerWatchTracker(16);
    let activeWatch: ReturnType<typeof client.variables.watch> | null = null;
    const stopSessionSub = client.session.session.subscribe((sess) => {
      if (sess === null && activeWatch !== null) {
        activeWatch.close();
        activeWatch = null;
      }
    });

    const drainServer = async () => {
      const errors: { type: 'error'; run_id: null; code: string; message: string }[] = [];
      server.applyFrom(sent(), (err) => errors.push(err));
      if (errors.length > 0) {
        await deliver(...errors);
      }
    };

    for (let cycle = 1; cycle <= 17; cycle++) {
      await deliver(hello(cycle, ready()), {
        type: 'synced',
        run_id: String(cycle),
        last_seq: null,
      });
      activeWatch = client.variables.watch([ENGINE], { history: 10 });
      await vi.advanceTimersByTimeAsync(0);
      await drainServer();

      expect(client.variables.watchProblem.get()).toBeNull();
      expect(server.watches.size).toBe(1);
      const [watchId] = [...server.watches.keys()];
      await deliver(values(watchId!, cycle * 100, false, engine(cycle * 100, cycle), cycle));
      expect(activeWatch.value(ENGINE)?.value).toBe(cycle);

      // Same-socket reset: session subscriber synchronously closes activeWatch right before
      // VariablesFeed invalidates asked buckets in the same turn.
      await deliver(hello(null), { type: 'synced', run_id: null, last_seq: null });
      await vi.advanceTimersByTimeAsync(0);
      await drainServer();

      expect(activeWatch).toBeNull();
      expect(server.watches.size).toBe(0);
      expect(client.variables.watchProblem.get()).toBeNull();
    }

    stopSessionSub();
    client.close();
  });

  it('leaves no orphaned watch id on the server when a watch remains open across same-socket hello(null) or closes before resync', async () => {
    const { client, sent, deliver } = setup();
    const server = createServerWatchTracker(16);

    await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });
    const watch = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect([...server.watches.keys()]).toEqual([1]);

    // Same-socket hello(null) while watch stays open, then Run 2 starts: rotates watch_id via
    // unwatch(1) + watch(2) so server watch count stays 1 without reusing the pre-reset id.
    await deliver(hello(null), { type: 'synced', run_id: null, last_seq: null });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(1);

    await deliver(
      { type: 'session', session: summary(2) },
      { type: 'variables', run_id: '2', variables: ready() },
    );
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(1);
    const [activeId] = [...server.watches.keys()];
    expect(activeId).toBe(2);
    await deliver(values(activeId!, 50, false, engine(50, 77), 2));
    expect(watch.value(ENGINE)?.value).toBe(77);

    // Same-socket hello(null) followed by closing the watch and receiving resync before microtask sync:
    // resyncWatches must still unwatch the live server watch id.
    await deliver(hello(null), { type: 'synced', run_id: null, last_seq: null });
    watch.close();
    await deliver({ type: 'resync', message: 'slow-client' });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);

    client.close();
  });

  it('never sends spurious unwatch on a new socket after WebSocket disconnect and reconnect', async () => {
    const { client, sockets, socket, sent, deliver } = setup();
    await deliver(hello(1, ready()), { type: 'synced', run_id: '1', last_seq: null });

    // Case 1: close watch while disconnected, flush microtask, then reconnect on a brand-new socket.
    const w1 = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: [ENGINE], period_ms: 100 }]);

    socket().fail();
    w1.close();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets.sockets.length).toBe(2);
    const sock2 = socket();
    sock2.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(sock2)).toEqual([]);

    // Case 2: close watch right before the new socket opens (while sync is still queued in a microtask).
    deliver.reset();
    await deliver(hello(2, ready()), { type: 'synced', run_id: '2', last_seq: null });
    const w2 = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(sock2)).toEqual([{ type: 'watch', id: 2, variables: [ENGINE], period_ms: 100 }]);

    sock2.fail();
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets.sockets.length).toBe(3);
    const sock3 = socket();
    w2.close();
    sock3.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(sock3)).toEqual([]);

    // Case 3: watch survives reconnect via resume(), then closes synchronously on same-socket hello(null)
    // on the new socket -> MUST send unwatch for the resumed watch id on that new socket.
    deliver.reset();
    await deliver(hello(3, ready()), { type: 'synced', run_id: '3', last_seq: null });
    let w3: ReturnType<typeof client.variables.watch> | null = client.variables.watch([ENGINE], {
      periodMs: 100,
    });
    await vi.advanceTimersByTimeAsync(0);
    sock3.fail();
    await vi.advanceTimersByTimeAsync(500);
    const sock4 = socket();
    sock4.open();
    deliver.reset();
    expect(sent(sock4)).toEqual([{ type: 'watch', id: 3, variables: [ENGINE], period_ms: 100 }]);

    const stopSub = client.session.session.subscribe((sess) => {
      if (sess === null && w3 !== null) {
        w3.close();
        w3 = null;
      }
    });
    await deliver(hello(3, ready()), { type: 'synced', run_id: '3', last_seq: null });
    await deliver(hello(null), { type: 'synced', run_id: null, last_seq: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(sock4)).toEqual([
      { type: 'watch', id: 3, variables: [ENGINE], period_ms: 100 },
      { type: 'unwatch', id: 3 },
    ]);

    stopSub();
    client.close();
  });

  it('keeps watch_id on pure shrink and delivers in-flight 100 ms and 20 ms burst frames with zero drops or false gaps', async () => {
    const { client, sent, deliver } = setup();
    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });

    // Part A: 100 ms bucket shrinks from 3 variables -> 1 variable, single in-flight frame in 1 RTT window.
    const keepSlow = client.variables.watch([ENGINE], { periodMs: 100, history: 20 });
    const extraSlow = client.variables.watch([SPEED, TEMP], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual([
      { type: 'watch', id: 1, variables: [ENGINE, SPEED, TEMP], period_ms: 100 },
    ]);

    const threeVarsFrame = (watchId: number, ms: number, demand: number) =>
      values(watchId, ms, false, {
        Engine: {
          sample_ms: ms,
          values: { 'engine.demand': demand, 'engine.speed': demand * 10, 'engine.temp': 70 },
        },
      });

    await deliver(threeVarsFrame(1, 100, 10), threeVarsFrame(1, 200, 20));
    const beforeShrinkSent = sent().length;

    extraSlow.close();
    await vi.advanceTimersByTimeAsync(0);
    // In-place replacement on id 1 (no unwatch, no id rotation).
    expect(sent().slice(beforeShrinkSent)).toEqual([
      { type: 'watch', id: 1, variables: [ENGINE], period_ms: 100 },
    ]);

    // In-flight frame carrying all 3 pre-shrink variables arrives during 1 RTT, followed by post-shrink frame.
    await deliver(threeVarsFrame(1, 300, 30), values(1, 400, false, engine(400, 40)));
    expect(keepSlow.history(ENGINE)).toEqual([
      { sampleMs: 100, value: 10 },
      { sampleMs: 200, value: 20 },
      { sampleMs: 300, value: 30 },
      { sampleMs: 400, value: 40 },
    ]);
    expect(keepSlow.history(ENGINE).every((p) => p.gapBefore === undefined)).toBe(true);
    keepSlow.close();
    await vi.advanceTimersByTimeAsync(0);

    // Part B: 20 ms bucket shrinks from 3 variables -> 1 variable during a 5-frame burst in a 100 ms RTT window.
    const beforeFastSent = sent().length;
    const keepFast = client.variables.watch([ENGINE], { periodMs: 20, history: 20 });
    const extraFast = client.variables.watch([SPEED, TEMP], { periodMs: 20 });
    await vi.advanceTimersByTimeAsync(0);
    const fastWatch = sent()[beforeFastSent] as { type: string; id: number; period_ms: number };
    expect(fastWatch).toEqual({
      type: 'watch',
      id: 2,
      variables: [ENGINE, SPEED, TEMP],
      period_ms: 20,
    });

    await deliver(threeVarsFrame(2, 20, 1), threeVarsFrame(2, 40, 2));
    const beforeFastShrink = sent().length;
    extraFast.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(beforeFastShrink)).toEqual([
      { type: 'watch', id: 2, variables: [ENGINE], period_ms: 20 },
    ]);

    // 5 consecutive in-flight frames arrive during the 100 ms RTT window, plus 1 post-shrink frame.
    await deliver(
      threeVarsFrame(2, 60, 3),
      threeVarsFrame(2, 80, 4),
      threeVarsFrame(2, 100, 5),
      threeVarsFrame(2, 120, 6),
      threeVarsFrame(2, 140, 7),
      values(2, 160, false, engine(160, 8)),
    );
    expect(keepFast.history(ENGINE)).toEqual([
      { sampleMs: 20, value: 1 },
      { sampleMs: 40, value: 2 },
      { sampleMs: 60, value: 3 },
      { sampleMs: 80, value: 4 },
      { sampleMs: 100, value: 5 },
      { sampleMs: 120, value: 6 },
      { sampleMs: 140, value: 7 },
      { sampleMs: 160, value: 8 },
    ]);
    expect(keepFast.history(ENGINE).every((p) => p.gapBefore === undefined)).toBe(true);
    keepFast.close();
    await vi.advanceTimersByTimeAsync(0);

    // Part C: pure shrink from 'all' to a named subset also preserves watch_id without dropping in-flight frames.
    const keepNamed = client.variables.watch([ENGINE], { periodMs: 100, history: 10 });
    const allWatch = client.variables.watch('all', { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    const allId = (sent().at(-1) as { id: number }).id;
    const beforeAllShrink = sent().length;
    allWatch.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(beforeAllShrink)).toEqual([
      { type: 'watch', id: allId, variables: [ENGINE], period_ms: 100 },
    ]);
    await deliver(values(allId, 500, false, engine(500, 55, 999)));
    expect(keepNamed.value(ENGINE)?.value).toBe(55);

    keepNamed.close();
    client.close();
  });

  it('still rotates watch_id and rejects stale frames on expansion, key replacement, and close-reopen renew', async () => {
    const { client, sent, deliver } = setup();
    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });

    // 1. Expansion ([ENGINE] -> [ENGINE, SPEED]) rotates watch_id and guards paused settlement.
    const wEngine = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    await deliver(values(1, 100, true, engine(100, 10)));
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    const beforeExpand = sent().length;
    const wSpeed = client.variables.watch([SPEED], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(beforeExpand)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [ENGINE, SPEED], period_ms: 100 },
    ]);
    // Stale in-flight paused frame on old id 1 must not satisfy paused settlement for newly added SPEED.
    await deliver(values(1, 100, true, engine(100, 99)));
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(wEngine.value(ENGINE)?.value).toBe(10);
    await deliver(values(2, 100, true, engine(100, 12, 500)));
    expect(pausedSettlementFor(client.variables, SPEED)?.simMs).toBe(100);

    // 2. Replacement ([ENGINE, SPEED] -> [ENGINE, TEMP]) rotates watch_id.
    const beforeReplace = sent().length;
    wSpeed.close();
    const wTemp = client.variables.watch([TEMP], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(beforeReplace)).toEqual([
      { type: 'unwatch', id: 2 },
      { type: 'watch', id: 3, variables: [ENGINE, TEMP], period_ms: 100 },
    ]);
    await deliver(values(2, 200, true, engine(200, 88)));
    expect(pausedSettlementFor(client.variables, TEMP)).toBeNull();
    await deliver(
      values(3, 200, true, {
        Engine: { sample_ms: 200, values: { 'engine.demand': 15, 'engine.temp': 65 } },
      }),
    );
    expect(pausedSettlementFor(client.variables, TEMP)?.simMs).toBe(200);

    // 3. Renew (close and reopen the same variable before sync) rotates watch_id even with same keys.
    const beforeRenew = sent().length;
    wTemp.close();
    const wTempAgain = client.variables.watch([TEMP], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(beforeRenew)).toEqual([
      { type: 'unwatch', id: 3 },
      { type: 'watch', id: 4, variables: [ENGINE, TEMP], period_ms: 100 },
    ]);
    await deliver(
      values(3, 200, true, {
        Engine: { sample_ms: 200, values: { 'engine.demand': 99, 'engine.temp': 99 } },
      }),
    );
    expect(wTempAgain.value(TEMP)).toBeUndefined();
    expect(pausedSettlementFor(client.variables, TEMP)).toBeNull();

    wEngine.close();
    wTempAgain.close();
    client.close();
  });

  it('rotates watch_id on expansion after same-socket hello(null) and rejects in-flight frames on the old id', async () => {
    const { client, sent, deliver } = setup();
    const server = createServerWatchTracker(16);

    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });
    const wEngine = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect([...server.watches.keys()]).toEqual([1]);

    await deliver(values(1, 100, true, engine(100, 10), 1));
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Same-socket reset clears askedKey/askedKeys while server watch id 1 remains live.
    await deliver(hello(null), { type: 'synced', run_id: null, last_seq: null });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect([...server.watches.keys()]).toEqual([1]);

    // Expand {ENGINE} -> {ENGINE, SPEED} before Run 2 starts; sync must rotate away from id 1.
    const beforeExpand = sent().length;
    const wSpeed = client.variables.watch([SPEED], { periodMs: 100 });
    await deliver(
      { type: 'session', session: summary(2) },
      { type: 'variables', run_id: '2', variables: readyThreeVars() },
      { type: 'synced', run_id: '2', last_seq: null },
    );
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());

    expect(sent().slice(beforeExpand)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [ENGINE, SPEED], period_ms: 100 },
    ]);
    expect(server.watches.size).toBe(1);
    expect([...server.watches.keys()]).toEqual([2]);

    // In-flight paused frame from pre-update server watch id 1 must be rejected and must not
    // falsely satisfy pausedSettlementFor(SPEED).
    await deliver(values(1, 0, true, engine(0, 99), 2));
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(wEngine.value(ENGINE)).toBeUndefined();
    expect(wSpeed.value(SPEED)).toBeUndefined();

    // Fresh paused frame on rotated id 2 settles both variables cleanly.
    await deliver(values(2, 0, true, engine(0, 12, 500), 2));
    expect(pausedSettlementFor(client.variables, SPEED)?.simMs).toBe(0);
    expect(wEngine.value(ENGINE)?.value).toBe(12);
    expect(wSpeed.value(SPEED)?.value).toBe(500);

    wEngine.close();
    wSpeed.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it('rotates watch_id on key replacement after same-socket hello(null) and rejects in-flight frames on the old id', async () => {
    const { client, sent, deliver } = setup();
    const server = createServerWatchTracker(16);

    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });
    const wEngine = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect([...server.watches.keys()]).toEqual([1]);

    await deliver(values(1, 100, true, engine(100, 10), 1));
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Same-socket reset leaves watch id 1 live on the server while askedKey/askedKeys are cleared.
    await deliver(hello(null), { type: 'synced', run_id: null, last_seq: null });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect([...server.watches.keys()]).toEqual([1]);

    // Replace {ENGINE} -> {SPEED} for Run 2: must rotate away from id 1.
    const beforeReplace = sent().length;
    wEngine.close();
    const wSpeed = client.variables.watch([SPEED], { periodMs: 100 });
    await deliver(
      { type: 'session', session: summary(2) },
      { type: 'variables', run_id: '2', variables: readyThreeVars() },
      { type: 'synced', run_id: '2', last_seq: null },
    );
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());

    expect(sent().slice(beforeReplace)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [SPEED], period_ms: 100 },
    ]);
    expect(server.watches.size).toBe(1);
    expect([...server.watches.keys()]).toEqual([2]);

    // In-flight paused frame from pre-replacement server watch id 1 must not settle SPEED.
    await deliver(values(1, 0, true, engine(0, 77), 2));
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(wSpeed.value(SPEED)).toBeUndefined();

    // Fresh paused frame on rotated id 2 settles SPEED cleanly.
    await deliver(
      values(2, 0, true, { Engine: { sample_ms: 0, values: { 'engine.speed': 1500 } } }, 2),
    );
    expect(pausedSettlementFor(client.variables, SPEED)?.simMs).toBe(0);
    expect(wSpeed.value(SPEED)?.value).toBe(1500);

    wSpeed.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it('rotates watch_id when same-socket resync interrupts a queued expansion', async () => {
    const { client, sent, deliver } = setup();
    const server = createServerWatchTracker(16);

    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });
    const wEngine = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect([...server.watches.keys()]).toEqual([1]);

    await deliver(values(1, 100, true, engine(100, 10), 1));
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Queue expansion synchronously on `variables` in the same batch right before `resync`
    // invokes resyncWatches() before the microtask can flush.
    let armed = true;
    let wSpeed: ReturnType<typeof client.variables.watch> | null = null;
    const stopState = client.variables.state.subscribe(() => {
      if (!armed) return;
      armed = false;
      wSpeed = client.variables.watch([SPEED], { periodMs: 100 });
    });

    const beforeResync = sent().length;
    await deliver(
      { type: 'variables', run_id: '1', variables: readyThreeVars() },
      { type: 'resync', message: 'slow-client' },
    );
    await vi.advanceTimersByTimeAsync(0);
    stopState();
    server.applyFrom(sent());

    expect(wSpeed).not.toBeNull();
    expect(sent().slice(beforeResync)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [ENGINE, SPEED], period_ms: 100 },
    ]);
    expect(server.watches.size).toBe(1);
    expect([...server.watches.keys()]).toEqual([2]);

    // In-flight paused frame from pre-expansion watch id 1 must be rejected.
    await deliver(values(1, 100, true, engine(100, 99), 1));
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(wEngine.value(ENGINE)?.value).toBe(10);
    expect(wSpeed!.value(SPEED)).toBeUndefined();

    // Fresh paused frame on rotated id 2 settles both variables.
    await deliver(values(2, 100, true, engine(100, 14, 600), 1));
    expect(pausedSettlementFor(client.variables, SPEED)?.simMs).toBe(100);
    expect(wEngine.value(ENGINE)?.value).toBe(14);
    expect(wSpeed!.value(SPEED)?.value).toBe(600);

    wEngine.close();
    wSpeed!.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it('rotates watch_id when same-socket resync interrupts a queued close-reopen renew', async () => {
    const { client, sent, deliver } = setup();
    const server = createServerWatchTracker(16);

    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });
    const wEngine = client.variables.watch([ENGINE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect([...server.watches.keys()]).toEqual([1]);

    await deliver(values(1, 100, true, engine(100, 10), 1));
    expect(wEngine.value(ENGINE)?.value).toBe(10);

    // Queue close + reopen synchronously on `variables` in the same batch right before `resync`.
    let armed = true;
    let wReopened: ReturnType<typeof client.variables.watch> | null = null;
    const stopState = client.variables.state.subscribe(() => {
      if (!armed) return;
      armed = false;
      wEngine.close();
      wReopened = client.variables.watch([ENGINE], { periodMs: 100 });
    });

    const beforeResync = sent().length;
    await deliver(
      { type: 'variables', run_id: '1', variables: readyThreeVars() },
      { type: 'resync', message: 'slow-client' },
    );
    await vi.advanceTimersByTimeAsync(0);
    stopState();
    server.applyFrom(sent());

    expect(wReopened).not.toBeNull();
    expect(sent().slice(beforeResync)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [ENGINE], period_ms: 100 },
    ]);
    expect(server.watches.size).toBe(1);
    expect([...server.watches.keys()]).toEqual([2]);

    // Stale pre-renew frame on old id 1 must not pollute the reopened handle or settle paused state.
    await deliver(values(1, 100, true, engine(100, 99), 1));
    expect(wReopened!.value(ENGINE)).toBeUndefined();
    expect(pausedSettlementFor(client.variables, ENGINE)).toBeNull();

    // Fresh frame on rotated id 2 populates the reopened handle cleanly.
    await deliver(values(2, 100, true, engine(100, 42), 1));
    expect(wReopened!.value(ENGINE)?.value).toBe(42);
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    wReopened!.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it('rotates watch_id when a watch_variables-overflowed bucket drops below limit with a newly added key', async () => {
    const { client, http, sent, deliver } = setup();
    const server = createServerWatchTracker(16);
    const TORQUE = { peer: 'Engine', name: 'engine.torque' };
    const readyFourVars = () =>
      makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          variables: [
            makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 }),
            makeVarDef('engine.speed'),
            makeVarDef('engine.temp'),
            makeVarDef('engine.torque'),
          ],
        },
      ]);

    const app = httpExample('app').response as { limits: Record<string, number> };
    const loading = client.loadApp();
    http.expectOne('api/app').flush({ ...app, limits: { ...app.limits, watch_variables: 2 } });
    await loading;

    await deliver(hello(1, readyFourVars()), { type: 'synced', run_id: '1', last_seq: null });

    // 3 named variables exceed watch_variables=2 -> wire subscribes with 'all'.
    const wA = client.variables.watch([ENGINE], { periodMs: 100 });
    const wBC = client.variables.watch([SPEED, TEMP], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: 'all', period_ms: 100 }]);

    // Paused frame includes unwatched TORQUE, which takeValues() discards because no handle watches it.
    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: {
            'engine.demand': 10,
            'engine.speed': 1000,
            'engine.temp': 80,
            'engine.torque': 250,
          },
        },
      }),
    );
    expect(wA.value(ENGINE)?.value).toBe(10);
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Replace {ENGINE, SPEED, TEMP} -> {ENGINE, TORQUE} (below limit): TORQUE was never watched
    // under id 1, so sync must rotate watch_id and clear stale paused settlement.
    const beforeReplace = sent().length;
    wBC.close();
    const wD = client.variables.watch([TORQUE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());

    expect(sent().slice(beforeReplace)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [ENGINE, TORQUE], period_ms: 100 },
    ]);
    expect([...server.watches.keys()]).toEqual([2]);
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(pausedSettlementFor(client.variables, ENGINE)).toBeNull();
    expect(wD.value(TORQUE)).toBeUndefined();

    // Stale in-flight paused frame on old watch_id 1 must be ignored.
    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: { 'engine.demand': 99, 'engine.torque': 999 },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(wD.value(TORQUE)).toBeUndefined();

    // Fresh paused frame on rotated watch_id 2 settles TORQUE cleanly.
    await deliver(
      values(2, 100, true, {
        Engine: {
          sample_ms: 100,
          values: { 'engine.demand': 12, 'engine.torque': 260 },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)?.simMs).toBe(100);
    expect(wD.value(TORQUE)?.value).toBe(260);

    wA.close();
    wD.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it('rotates watch_id when a byte-overflowed named bucket drops below limit with a newly added key', async () => {
    const { client, sent, deliver } = setup();
    const server = createServerWatchTracker(16);
    const LONG_B = { peer: 'Engine', name: 'b_' + 'x'.repeat(110_000) };
    const LONG_C = { peer: 'Engine', name: 'c_' + 'y'.repeat(110_000) };

    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });

    // 3 named variables fit within watch_variables (2000) but exceed WATCH_MESSAGE_BYTES (200 KiB).
    const wA = client.variables.watch([ENGINE], { periodMs: 100 });
    const wLongBC = client.variables.watch([LONG_B, LONG_C], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: 'all', period_ms: 100 }]);

    // Paused frame includes unwatched SPEED, which takeValues() discards.
    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: {
            'engine.demand': 15,
            [LONG_B.name]: 1,
            [LONG_C.name]: 2,
            'engine.speed': 1200,
          },
        },
      }),
    );
    expect(wA.value(ENGINE)?.value).toBe(15);
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Replace {ENGINE, LONG_B, LONG_C} -> {ENGINE, SPEED} (below byte limit): must rotate watch_id.
    const beforeReplace = sent().length;
    wLongBC.close();
    const wD = client.variables.watch([SPEED], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());

    expect(sent().slice(beforeReplace)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [ENGINE, SPEED], period_ms: 100 },
    ]);
    expect([...server.watches.keys()]).toEqual([2]);
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(wD.value(SPEED)).toBeUndefined();

    // Stale paused frame on old watch_id 1 is rejected; fresh frame on watch_id 2 settles SPEED.
    await deliver(values(1, 100, true, engine(100, 99, 9999)));
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(wD.value(SPEED)).toBeUndefined();

    await deliver(values(2, 100, true, engine(100, 16, 1300)));
    expect(pausedSettlementFor(client.variables, SPEED)?.simMs).toBe(100);
    expect(wD.value(SPEED)?.value).toBe(1300);

    wA.close();
    wD.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it('preserves watch_id with zero dropped in-flight frames when a watch_variables-overflowed bucket purely shrinks below limit', async () => {
    const { client, http, sent, deliver } = setup();
    const app = httpExample('app').response as { limits: Record<string, number> };
    const loading = client.loadApp();
    http.expectOne('api/app').flush({ ...app, limits: { ...app.limits, watch_variables: 2 } });
    await loading;

    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });

    // 3 named variables exceed watch_variables=2 -> wire subscribes with 'all' on watch_id 1.
    const wAB = client.variables.watch([ENGINE, SPEED], { periodMs: 100, history: 10 });
    const wC = client.variables.watch([TEMP], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: 'all', period_ms: 100 }]);

    const threeVarsFrame = (watchId: number, ms: number, demand: number, speed: number) =>
      values(watchId, ms, false, {
        Engine: {
          sample_ms: ms,
          values: { 'engine.demand': demand, 'engine.speed': speed, 'engine.temp': 75 },
        },
      });

    await deliver(threeVarsFrame(1, 100, 10, 1000));
    const beforeShrink = sent().length;

    // Pure shrink {ENGINE, SPEED, TEMP} -> {ENGINE, SPEED} (within watch_variables=2) keeps id 1.
    wC.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().slice(beforeShrink)).toEqual([
      { type: 'watch', id: 1, variables: [ENGINE, SPEED], period_ms: 100 },
    ]);

    // In-flight frame carrying all 3 pre-shrink variables and post-shrink frame both arrive cleanly.
    await deliver(threeVarsFrame(1, 200, 20, 2000), values(1, 300, false, engine(300, 30, 3000)));
    expect(wAB.history(ENGINE)).toEqual([
      { sampleMs: 100, value: 10 },
      { sampleMs: 200, value: 20 },
      { sampleMs: 300, value: 30 },
    ]);
    expect(wAB.history(SPEED)).toEqual([
      { sampleMs: 100, value: 1000 },
      { sampleMs: 200, value: 2000 },
      { sampleMs: 300, value: 3000 },
    ]);
    expect(wAB.history(ENGINE).every((p) => p.gapBefore === undefined)).toBe(true);
    expect(wAB.history(SPEED).every((p) => p.gapBefore === undefined)).toBe(true);

    wAB.close();
    await vi.advanceTimersByTimeAsync(0);
    client.close();
  });

  it('narrows askedKeys on overflow-to-overflow shrink without wire traffic so a later below-limit reopen rotates watch_id', async () => {
    const { client, http, sent, deliver } = setup();
    const server = createServerWatchTracker(16);
    const TORQUE = { peer: 'Engine', name: 'engine.torque' };
    const readyFourVars = () =>
      makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          variables: [
            makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 }),
            makeVarDef('engine.speed'),
            makeVarDef('engine.temp'),
            makeVarDef('engine.torque'),
          ],
        },
      ]);

    const app = httpExample('app').response as { limits: Record<string, number> };
    const loading = client.loadApp();
    http.expectOne('api/app').flush({ ...app, limits: { ...app.limits, watch_variables: 2 } });
    await loading;

    await deliver(hello(1, readyFourVars()), { type: 'synced', run_id: '1', last_seq: null });

    // 4 named variables exceed watch_variables=2 -> wire subscribes with 'all' on watch_id 1.
    const wA = client.variables.watch([ENGINE], { periodMs: 100 });
    const wBC = client.variables.watch([SPEED, TEMP], { periodMs: 100 });
    const wD = client.variables.watch([TORQUE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: 'all', period_ms: 100 }]);

    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: {
            'engine.demand': 10,
            'engine.speed': 1000,
            'engine.temp': 80,
            'engine.torque': 250,
          },
        },
      }),
    );
    expect(wD.value(TORQUE)?.value).toBe(250);
    expect(pausedSettlementFor(client.variables, TORQUE)?.simMs).toBe(100);

    // Pure shrink {ENGINE, SPEED, TEMP, TORQUE} -> {ENGINE, SPEED, TEMP} stays overflowed on wire:
    // must narrow askedKeys with zero extra wire traffic.
    const beforeShrink = sent().length;
    wD.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent().slice(beforeShrink)).toEqual([]);
    expect([...server.watches.keys()]).toEqual([1]);
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Transition {ENGINE, SPEED, TEMP} -> {ENGINE, TORQUE} (below limit): TORQUE is no longer in
    // narrowed askedKeys, so sync must rotate watch_id and clear stale paused settlement.
    const beforeReopen = sent().length;
    wBC.close();
    const wD2 = client.variables.watch([TORQUE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());

    expect(sent().slice(beforeReopen)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [ENGINE, TORQUE], period_ms: 100 },
    ]);
    expect([...server.watches.keys()]).toEqual([2]);
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(wD2.value(TORQUE)).toBeUndefined();

    // Stale paused frame on old watch_id 1 is rejected; fresh frame on watch_id 2 settles TORQUE.
    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: { 'engine.demand': 99, 'engine.torque': 999 },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(wD2.value(TORQUE)).toBeUndefined();

    await deliver(
      values(2, 100, true, {
        Engine: {
          sample_ms: 100,
          values: { 'engine.demand': 12, 'engine.torque': 260 },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)?.simMs).toBe(100);
    expect(wD2.value(TORQUE)?.value).toBe(260);

    wA.close();
    wD2.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it("narrows askedKeys when closing watch('all') with an overflowed named set remaining so a later below-limit replacement rotates watch_id", async () => {
    const { client, http, sent, deliver } = setup();
    const server = createServerWatchTracker(16);
    const TORQUE = { peer: 'Engine', name: 'engine.torque' };
    const readyFourVars = () =>
      makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          variables: [
            makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 }),
            makeVarDef('engine.speed'),
            makeVarDef('engine.temp'),
            makeVarDef('engine.torque'),
          ],
        },
      ]);

    const app = httpExample('app').response as { limits: Record<string, number> };
    const loading = client.loadApp();
    http.expectOne('api/app').flush({ ...app, limits: { ...app.limits, watch_variables: 2 } });
    await loading;

    await deliver(hello(1, readyFourVars()), { type: 'synced', run_id: '1', last_seq: null });

    // Open watch('all') alongside an overflowed named set {ENGINE, SPEED, TEMP} (> watch_variables=2).
    const wAll = client.variables.watch('all', { periodMs: 100 });
    const wA = client.variables.watch([ENGINE], { periodMs: 100 });
    const wBC = client.variables.watch([SPEED, TEMP], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: 'all', period_ms: 100 }]);

    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: {
            'engine.demand': 10,
            'engine.speed': 1000,
            'engine.temp': 80,
            'engine.torque': 250,
          },
        },
      }),
    );
    expect(wAll.value(TORQUE)?.value).toBe(250);
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Closing watch('all') leaves overflowed {ENGINE, SPEED, TEMP}: wire stays 'all' with 0 extra
    // traffic while askedKeys narrows from 'all' to {ENGINE, SPEED, TEMP}.
    const beforeCloseAll = sent().length;
    wAll.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent().slice(beforeCloseAll)).toEqual([]);
    expect([...server.watches.keys()]).toEqual([1]);
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Replacing {ENGINE, SPEED, TEMP} with {ENGINE, TORQUE} (below limit) must rotate watch_id.
    const beforeReplace = sent().length;
    wBC.close();
    const wD = client.variables.watch([TORQUE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());

    expect(sent().slice(beforeReplace)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [ENGINE, TORQUE], period_ms: 100 },
    ]);
    expect([...server.watches.keys()]).toEqual([2]);
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(wD.value(TORQUE)).toBeUndefined();

    // Stale paused frame on old watch_id 1 is rejected; fresh frame on watch_id 2 settles TORQUE.
    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: { 'engine.demand': 99, 'engine.torque': 999 },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(wD.value(TORQUE)).toBeUndefined();

    await deliver(
      values(2, 100, true, {
        Engine: {
          sample_ms: 100,
          values: { 'engine.demand': 14, 'engine.torque': 270 },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)?.simMs).toBe(100);
    expect(wD.value(TORQUE)?.value).toBe(270);

    wA.close();
    wD.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it('rotates watch_id on overflow-to-overflow expansion so newly added variables keep pausedSettlementFor null', async () => {
    const { client, http, sent, deliver } = setup();
    const server = createServerWatchTracker(16);
    const TORQUE = { peer: 'Engine', name: 'engine.torque' };
    const readyFourVars = () =>
      makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          variables: [
            makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 }),
            makeVarDef('engine.speed'),
            makeVarDef('engine.temp'),
            makeVarDef('engine.torque'),
          ],
        },
      ]);

    const app = httpExample('app').response as { limits: Record<string, number> };
    const loading = client.loadApp();
    http.expectOne('api/app').flush({ ...app, limits: { ...app.limits, watch_variables: 2 } });
    await loading;

    await deliver(hello(1, readyFourVars()), { type: 'synced', run_id: '1', last_seq: null });

    // Start with overflowed {ENGINE, SPEED, TEMP} (> watch_variables=2) on watch_id 1.
    const wABC = client.variables.watch([ENGINE, SPEED, TEMP], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: 'all', period_ms: 100 }]);

    // Paused frame includes unwatched TORQUE, which takeValues() discards.
    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: {
            'engine.demand': 10,
            'engine.speed': 1000,
            'engine.temp': 80,
            'engine.torque': 250,
          },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Expand {ENGINE, SPEED, TEMP} -> {ENGINE, SPEED, TEMP, TORQUE} (still overflowed on wire):
    // must rotate watch_id so TORQUE does not inherit stale paused settlement from watch_id 1.
    const beforeExpand = sent().length;
    const wD = client.variables.watch([TORQUE], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());

    expect(sent().slice(beforeExpand)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: 'all', period_ms: 100 },
    ]);
    expect([...server.watches.keys()]).toEqual([2]);
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(wD.value(TORQUE)).toBeUndefined();

    // Stale paused frame on old watch_id 1 is rejected; fresh frame on watch_id 2 settles TORQUE.
    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: { 'engine.demand': 99, 'engine.torque': 999 },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(wD.value(TORQUE)).toBeUndefined();

    await deliver(
      values(2, 100, true, {
        Engine: {
          sample_ms: 100,
          values: {
            'engine.demand': 15,
            'engine.speed': 1100,
            'engine.temp': 81,
            'engine.torque': 280,
          },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)?.simMs).toBe(100);
    expect(wD.value(TORQUE)?.value).toBe(280);

    wABC.close();
    wD.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it("rotates watch_id when watch('all') is added to an overflowed named bucket so unwatched variables keep pausedSettlementFor null", async () => {
    const { client, http, sent, deliver } = setup();
    const server = createServerWatchTracker(16);
    const TORQUE = { peer: 'Engine', name: 'engine.torque' };
    const readyFourVars = () =>
      makeVariablesSummary([
        {
          name: 'Engine',
          connected: true,
          variables: [
            makeVarDef('engine.demand', { unit: '%', min: 0, max: 100 }),
            makeVarDef('engine.speed'),
            makeVarDef('engine.temp'),
            makeVarDef('engine.torque'),
          ],
        },
      ]);

    const app = httpExample('app').response as { limits: Record<string, number> };
    const loading = client.loadApp();
    http.expectOne('api/app').flush({ ...app, limits: { ...app.limits, watch_variables: 2 } });
    await loading;

    await deliver(hello(1, readyFourVars()), { type: 'synced', run_id: '1', last_seq: null });

    // Start with overflowed {ENGINE, SPEED, TEMP} (> watch_variables=2) on watch_id 1.
    const wABC = client.variables.watch([ENGINE, SPEED, TEMP], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: 'all', period_ms: 100 }]);

    // Paused frame includes unwatched TORQUE, which takeValues() discards.
    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: {
            'engine.demand': 10,
            'engine.speed': 1000,
            'engine.temp': 80,
            'engine.torque': 250,
          },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, ENGINE)?.simMs).toBe(100);

    // Adding watch('all') while wire is already 'all' must rotate watch_id so TORQUE does not
    // inherit stale paused settlement from watch_id 1.
    const beforeAll = sent().length;
    const wAll = client.variables.watch('all', { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());

    expect(sent().slice(beforeAll)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: 'all', period_ms: 100 },
    ]);
    expect([...server.watches.keys()]).toEqual([2]);
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(wAll.value(TORQUE)).toBeUndefined();

    // Stale paused frame on old watch_id 1 is rejected; fresh frame on watch_id 2 settles TORQUE.
    await deliver(
      values(1, 100, true, {
        Engine: {
          sample_ms: 100,
          values: { 'engine.demand': 99, 'engine.torque': 999 },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)).toBeNull();
    expect(wAll.value(TORQUE)).toBeUndefined();

    await deliver(
      values(2, 100, true, {
        Engine: {
          sample_ms: 100,
          values: {
            'engine.demand': 16,
            'engine.speed': 1200,
            'engine.temp': 82,
            'engine.torque': 290,
          },
        },
      }),
    );
    expect(pausedSettlementFor(client.variables, TORQUE)?.simMs).toBe(100);
    expect(wAll.value(TORQUE)?.value).toBe(290);

    wABC.close();
    wAll.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it('clears paused settlement and rotates watch_id on reopen after a transient socket.send() failure during pure shrink', async () => {
    const sockets = new FakeWebSockets();
    const http = new FakeHttp();
    const errors: unknown[] = [];
    let failNextSend = 0;
    const client = createClient({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'secret',
      socket: (url, handlers) => {
        const s = sockets.factory(url, handlers);
        return {
          send: (text) => {
            if (failNextSend > 0) {
              failNextSend--;
              throw new Error('transient send failure');
            }
            s.send(text);
          },
          close: () => s.close(),
        };
      },
      http: http.transport,
      onError: (error) => errors.push(error),
    });
    client.connect();
    const socket = () => sockets.sockets[sockets.sockets.length - 1];
    socket().open();
    const deliver = createStreamDeliver(socket);
    const sent = (s: FakeSocket = socket()) =>
      s.sent.filter((m) => (m as { type: string }).type !== 'auth');
    const server = createServerWatchTracker(16);

    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });

    const wA = client.variables.watch([ENGINE], { periodMs: 100 });
    const wB = client.variables.watch([SPEED], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: [ENGINE, SPEED], period_ms: 100 }]);

    await deliver(values(1, 100, true, engine(100, 10, 1000)));
    expect(wA.value(ENGINE)?.value).toBe(10);
    expect(wB.value(SPEED)?.value).toBe(1000);
    expect(pausedSettlementFor(client.variables, SPEED)?.simMs).toBe(100);

    // Pure shrink fails to send on the live open socket: must invalidate local asked/paused state
    // while keeping serverId so the subsequent reopen rotates watch_id cleanly.
    const beforeShrink = sent().length;
    failNextSend = 1;
    wB.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(1);
    expect(sent().slice(beforeShrink)).toEqual([]);
    expect(pausedSettlementFor(client.variables, ENGINE)).toBeNull();

    const wB2 = client.variables.watch([SPEED], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(sent().slice(beforeShrink)).toEqual([
      { type: 'unwatch', id: 1 },
      { type: 'watch', id: 2, variables: [ENGINE, SPEED], period_ms: 100 },
    ]);
    expect([...server.watches.keys()]).toEqual([2]);
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(pausedSettlementFor(client.variables, ENGINE)).toBeNull();
    expect(wB2.value(SPEED)).toBeUndefined();

    // Stale paused frame on old watch_id 1 is ignored; fresh frame on watch_id 2 settles SPEED.
    await deliver(values(1, 100, true, engine(100, 99, 9999)));
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(wB2.value(SPEED)).toBeUndefined();

    await deliver(values(2, 100, true, engine(100, 12, 1200)));
    expect(pausedSettlementFor(client.variables, SPEED)?.simMs).toBe(100);
    expect(wB2.value(SPEED)?.value).toBe(1200);

    wA.close();
    wB2.close();
    await vi.advanceTimersByTimeAsync(0);
    server.applyFrom(sent());
    expect(server.watches.size).toBe(0);
    client.close();
  });

  it('clears paused settlement on reopen while disconnected after an unsent pure shrink and resumes without spurious unwatch', async () => {
    const { client, sockets, socket, sent, deliver } = setup();
    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });

    const wA = client.variables.watch([ENGINE], { periodMs: 100 });
    const wB = client.variables.watch([SPEED], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: [ENGINE, SPEED], period_ms: 100 }]);

    await deliver(values(1, 100, true, engine(100, 10, 1000)));
    expect(wA.value(ENGINE)?.value).toBe(10);
    expect(wB.value(SPEED)?.value).toBe(1000);
    expect(pausedSettlementFor(client.variables, SPEED)?.simMs).toBe(100);

    // Disconnect, close B (unsent pure shrink), then reopen B before reconnect.
    socket().fail();
    wB.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(pausedSettlementFor(client.variables, ENGINE)).toBeNull();

    const wB2 = client.variables.watch([SPEED], { periodMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(pausedSettlementFor(client.variables, ENGINE)).toBeNull();
    expect(wB2.value(SPEED)).toBeUndefined();

    // Reconnect sends a fresh watch with zero spurious unwatch frames.
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets.sockets.length).toBe(2);
    const sock2 = socket();
    sock2.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(sock2)).toEqual([
      { type: 'watch', id: 2, variables: [ENGINE, SPEED], period_ms: 100 },
    ]);
    expect(pausedSettlementFor(client.variables, SPEED)).toBeNull();
    expect(wB2.value(SPEED)).toBeUndefined();

    deliver.reset();
    await deliver(hello(1, readyThreeVars()), { type: 'synced', run_id: '1', last_seq: null });
    await deliver(values(2, 100, true, engine(100, 15, 1500)));
    expect(pausedSettlementFor(client.variables, SPEED)?.simMs).toBe(100);
    expect(wB2.value(SPEED)?.value).toBe(1500);

    wA.close();
    wB2.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(sock2)).toEqual([
      { type: 'watch', id: 2, variables: [ENGINE, SPEED], period_ms: 100 },
      { type: 'unwatch', id: 2 },
    ]);
    client.close();
  });
});
