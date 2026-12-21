import { createClient } from './client';
import { FakeHttp, FakeRequest } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  HOLDING_STATE,
  createStreamDeliver,
  makeOperationMsg,
  makeSynced,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';
import { BoundVariable, VariableBinding } from './variable-binding';
import { OperationPeer, OperationView, VariableRef, WriteError } from './variables';
import { mergeOperationView } from './variables-writes';

// Checks the write status transitions (writeStatus and pending of client.variables.bind) by building orderings: sent →
// received → settled, with an input refused before sending (reject), a next value, a change of run or a reconnect in
// between, no "value sent" is left behind and the next write is sent. Server notifications come from a fake WebSocket,
// and api/write is answered by fake HTTP.

const OFFSET: VariableRef = { peer: 'Engine', name: 'engine.offset' };

const variables = (state: string, more: object = {}) =>
  makeVariablesSummary(
    [
      {
        name: 'Engine',
        connected: true,
        variables: [makeVarDef('engine.offset', { unit: 'rpm' })],
      },
    ],
    state,
    more,
  );
const TAKES_WRITES = {
  ...HOLDING_STATE,
  phase: 'running',
  paused: false,
  holding: false,
  speed: 1,
  pacing: 'on-time',
};
const hello = (id: string | number = '1', more: object = {}) =>
  makeVarHello(
    makeVarSession(id, { variables: variables('ready', more), launcher_state: TAKES_WRITES }),
  );
const synced = (id: string | number = '1') => makeSynced(id);
const operation = (seq: number, state: string, done: boolean) =>
  makeOperationMsg(seq, state, done, { applied_at_ms: state === 'applied' ? 200 : null });
const listed = (seq: number, state: string, done: boolean) => {
  const sent = operation(seq, state, done);
  return { seq, state: sent.state, done: sent.done, peers: sent.peers };
};

const REFUSED = {
  error: { code: 'variables-not-ready', message: 'the variables are not read yet', detail: null },
};

describe('the writes of a bound variable', () => {
  let fake: FakeWebSockets;
  let http: FakeHttp;
  let bound: VariableBinding;
  /** The last status delivered to the subscriber (if none yet, the status when bound). */
  let told: BoundVariable;
  let deliver: (...messages: unknown[]) => Promise<void>;

  beforeEach(async () => {
    vi.useFakeTimers();
    fake = new FakeWebSockets();
    http = new FakeHttp();
    const client = createClient({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'secret',
      socket: fake.factory,
      http: http.transport,
      onError: (error) => {
        throw error;
      },
    });
    client.connect();
    bound = client.variables.bind(OFFSET);
    told = bound.state.get();
    bound.state.subscribe((state) => (told = state));
    socket().open();
    deliver = createStreamDeliver(socket);
    await deliver(hello(), synced());
  });

  afterEach(() => {
    bound.close();
    vi.useRealTimers();
  });

  const socket = () => fake.sockets[fake.sockets.length - 1];

  /** Runs the Promise continuations (the writes settling). */
  const turn = () => vi.advanceTimersByTimeAsync(0);

  /** Takes an api/write not answered yet. */
  const requests = (): FakeRequest[] => {
    const found = http.requests.filter((r) => r.request.path === 'api/write');
    for (const request of found) http.requests.splice(http.requests.indexOf(request), 1);
    return found;
  };
  const valueOf = (request: FakeRequest) =>
    (request.request.body as { writes: { Engine: Record<string, unknown> } }).writes.Engine[
      'engine.offset'
    ];

  /**
   * The current status. Before reading, checks that the subscriber got the same status: get() rebuilds on every read,
   * so a missed notification (only the subscribed screen stuck with a stale status) cannot be found by looking at
   * get() alone.
   */
  const now = () => {
    const before = told;
    const fresh = bound.state.get();
    expect(before, 'the subscribers were not told of the last change').toEqual(fresh);
    return fresh;
  };
  const status = () => now().writeStatus;
  const pending = () => now().pending;
  /** The test bodies keep their pre-move form (writes.write(ref, value)): goes through a bind of the same variable. */
  const writes = {
    write: (_ref: VariableRef, value: number) => bound.write(value),
    reject: (_ref: VariableRef, message: string) => bound.reject(message),
  };

  /** The next write is sent at once instead of held (not stuck behind the previous write). */
  function expectNextIsSent(value: number) {
    writes.write(OFFSET, value);
    const sent = requests();
    expect(sent.map(valueOf)).toEqual([value]);
    return sent[0];
  }

  it('goes from sending over taken to applied, and shows the value sent until then', async () => {
    writes.write(OFFSET, 50);
    expect(status()).toEqual({ kind: 'sending', value: 50 });
    expect(pending()).toBe(50);
    requests()[0].flush({ run_id: '1', operation: 4 });
    expect(status()).toEqual({ kind: 'queued', seq: 4, value: 50 });
    expect(pending()).toBe(50);
    await deliver(operation(4, 'applied', true));
    expect(status()).toMatchObject({ kind: 'applied', at_ms: 200 });
    expect(pending()).toBeNull();
  });

  // Ordering A: an input refused before sending, while accepted and waiting for the result
  for (const [result, state] of [
    ['applied', 'applied'],
    ['failed', 'late'],
  ] as const) {
    it(`drops the value sent when a write taken before an input was refused is ${result}`, async () => {
      writes.write(OFFSET, 50);
      requests()[0].flush({ run_id: '1', operation: 4 });
      await deliver(operation(4, 'queued', false));
      writes.reject(OFFSET, 'not a number');
      // The input error does not touch the waiting write: the value sent is still shown
      expect(status()).toEqual({ kind: 'invalid', message: 'not a number' });
      expect(pending()).toBe(50);
      await deliver(operation(4, state, true));
      expect(pending()).toBeNull();
      // The status field stays at the last action (the refused input)
      expect(status()).toEqual({ kind: 'invalid', message: 'not a number' });
      const next = expectNextIsSent(60);
      expect(status()).toEqual({ kind: 'sending', value: 60 });
      expect(pending()).toBe(60);
      next.flush({ run_id: '1', operation: 5 });
      await deliver(operation(5, 'applied', true));
      expect(status()).toMatchObject({ kind: 'applied', at_ms: 200 });
      expect(pending()).toBeNull();
    });
  }

  // Ordering B: an input refused before sending while sending (before the server's answer), and then the write is
  // refused
  for (const [name, answer] of [
    ['refused (409)', { status: 409, statusText: 'Conflict' }],
    ['not answered in time (504)', { status: 504, statusText: 'Gateway Timeout' }],
    ['not answered at all', { status: 0, statusText: '' }],
  ] as const) {
    it(`goes on writing when a write sent before an input was refused is ${name}`, async () => {
      writes.write(OFFSET, 50);
      const [first] = requests();
      writes.reject(OFFSET, 'not a number');
      expect(pending()).toBe(50);
      if (answer.status === 0) first.flush(null, answer);
      else first.flush(REFUSED, answer);
      await turn();
      expect(pending()).toBeNull();
      expect(status()).toEqual({ kind: 'invalid', message: 'not a number' });
      const next = expectNextIsSent(60);
      next.flush({ run_id: '1', operation: 5 });
      expect(status()).toEqual({ kind: 'queued', seq: 5, value: 60 });
    });
  }

  it('sends the last value kept back once the write before it was taken, also after a refused input', async () => {
    writes.write(OFFSET, 50);
    const [first] = requests();
    writes.write(OFFSET, 55);
    writes.write(OFFSET, 60);
    expect(pending()).toBe(60);
    writes.reject(OFFSET, 'not a number');
    expect(requests()).toHaveLength(0);
    first.flush({ run_id: '1', operation: 4 });
    const [second] = requests();
    expect(valueOf(second)).toBe(60);
    expect(status()).toEqual({ kind: 'sending', value: 60 });
    // The result of the earlier write does not touch the later write's status or value sent
    await deliver(operation(4, 'applied', true));
    expect(status()).toEqual({ kind: 'sending', value: 60 });
    expect(pending()).toBe(60);
    second.flush({ run_id: '1', operation: 5 });
    await deliver(operation(5, 'late', true));
    expect(status()).toMatchObject({ kind: 'failed' });
    expect(pending()).toBeNull();
  });

  it('does not send the value kept back when the write before it is refused, and says why', async () => {
    writes.write(OFFSET, 50);
    const [first] = requests();
    writes.write(OFFSET, 60);
    first.flush(REFUSED, { status: 409, statusText: 'Conflict' });
    await turn();
    expect(requests()).toHaveLength(0);
    expect(status()).toMatchObject({ kind: 'refused', code: 'variables-not-ready' });
    expect(pending()).toBeNull();
    expectNextIsSent(70);
  });

  it('shows the result of the older write only while no newer one was sent', async () => {
    writes.write(OFFSET, 50);
    requests()[0].flush({ run_id: '1', operation: 4 });
    writes.write(OFFSET, 60); // 4 has been received, so this is sent at once
    const [second] = requests();
    await deliver(operation(4, 'late', true));
    expect(status()).toEqual({ kind: 'sending', value: 60 });
    expect(pending()).toBe(60);
    second.flush({ run_id: '1', operation: 5 });
    await deliver(operation(5, 'applied', true));
    expect(status()).toMatchObject({ kind: 'applied', at_ms: 200 });
    expect(pending()).toBeNull();
  });

  it('starts empty in the next run, and an answer of the run before does not touch it', async () => {
    writes.write(OFFSET, 50);
    const [first] = requests();
    writes.write(OFFSET, 60); // A held value: not sent to the next run
    await deliver(hello(2), synced(2));
    expect(status()).toEqual({ kind: 'idle' });
    expect(pending()).toBeNull();
    first.flush({ run_id: '1', operation: 4 });
    await turn();
    expect(requests()).toHaveLength(0);
    expect(status()).toEqual({ kind: 'idle' });
    expect(pending()).toBeNull();
    const next = expectNextIsSent(70);
    expect(next.request.body).toMatchObject({ run_id: '2' });
  });

  it('gives up a write that waits for its result when the next run starts', async () => {
    writes.write(OFFSET, 50);
    requests()[0].flush({ run_id: '1', operation: 4 });
    writes.reject(OFFSET, 'not a number');
    await deliver(hello(2), synced(2));
    expect(status()).toEqual({ kind: 'idle' });
    expect(pending()).toBeNull();
    expectNextIsSent(70);
  });

  it('immediately settles open write to unknown on WS disconnect and never resurrects it after reconnect (S-2)', async () => {
    writes.write(OFFSET, 50);
    requests()[0].flush({ run_id: '1', operation: 1 });
    await deliver(operation(1, 'queued', false));
    expect(status()).toEqual({ kind: 'queued', seq: 1, value: 50 });
    expect(pending()).toBe(50);

    socket().fail();
    expect(status()).toMatchObject({ kind: 'no-answer', code: 'disconnected' });
    expect(pending()).toBeNull();

    await vi.advanceTimersByTimeAsync(500);
    socket().open();
    const kept = [listed(1, 'queued', false)];
    for (let seq = 9; seq <= 40; seq++) kept.push(listed(seq, 'applied', true));
    await deliver(
      hello(1, { operations: kept, operations_from_seq: 9, operations_open_omitted: 0 }),
      synced(1),
    );
    await deliver(operation(1, 'applied', true));
    expect(status()).toMatchObject({ kind: 'no-answer', code: 'disconnected' });
    expect(pending()).toBeNull();
  });

  it('gives up a write whose result was lost while the connection was down', async () => {
    writes.write(OFFSET, 50);
    requests()[0].flush({ run_id: '1', operation: 1 });
    socket().fail();
    await vi.advanceTimersByTimeAsync(500);
    socket().open();
    // While disconnected, 1 settled and left the summary (not in the list and older than the boundary)
    const kept = [];
    for (let seq = 9; seq <= 40; seq++) kept.push(listed(seq, 'applied', true));
    await deliver(
      hello(1, { operations: kept, operations_from_seq: 9, operations_open_omitted: 0 }),
      synced(1),
    );
    expect(status()).toMatchObject({ kind: 'no-answer' });
    expect(pending()).toBeNull();
    expectNextIsSent(60);
  });
});

describe('mergeOperationView & WriteTracker monotonic operation reconciliation', () => {
  const peer = (state: string, extra: Partial<OperationPeer> = {}): OperationPeer => ({
    state,
    applied_at_ms: state === 'applied' ? 10 : null,
    late: false,
    reason: null,
    applied_writes: state === 'applied' ? 1 : null,
    failed_write: null,
    ...extra,
  });

  const op = (
    seq: number,
    state: string,
    done: boolean,
    peers: Record<string, OperationPeer>,
  ): OperationView => ({
    run_id: '1',
    seq,
    state,
    done,
    peers,
  });

  it('orders sent < queued < disconnected < settled and derives top-level done/state from merged peers', () => {
    // WS queued + HTTP disconnected -> preserves disconnected and reason
    const wsQueuedHttpDisc = mergeOperationView(
      op(1, 'queued', false, { Engine: peer('queued') }),
      op(1, 'queued', false, { Engine: peer('disconnected', { reason: 'ECU dropped' }) }),
    );
    expect(wsQueuedHttpDisc).toMatchObject({
      state: 'queued',
      done: false,
      peers: { Engine: { state: 'disconnected', reason: 'ECU dropped' } },
    });

    // Complementary non-done peers: {Engine: queued, Receiver: sent} + {Engine: sent, Receiver: queued} -> state: 'queued'
    const compQueued = mergeOperationView(
      op(2, 'sent', false, { Engine: peer('queued'), Receiver: peer('sent') }),
      op(2, 'sent', false, { Engine: peer('sent'), Receiver: peer('queued') }),
    );
    expect(compQueued).toMatchObject({
      state: 'queued',
      done: false,
      peers: { Engine: { state: 'queued' }, Receiver: { state: 'queued' } },
    });

    // Complementary all-settled mixed peers -> done: true, state: 'mixed'
    const compMixed = mergeOperationView(
      op(3, 'queued', false, { Engine: peer('applied'), Receiver: peer('queued') }),
      op(3, 'queued', false, {
        Engine: peer('queued'),
        Receiver: peer('rejected', { reason: 'queue full', applied_writes: 0, failed_write: 0 }),
      }),
    );
    expect(compMixed).toMatchObject({
      state: 'mixed',
      done: true,
      peers: {
        Engine: { state: 'applied', applied_at_ms: 10 },
        Receiver: { state: 'rejected', reason: 'queue full', applied_writes: 0, failed_write: 0 },
      },
    });

    // Complementary all-settled identical peers -> done: true, single state
    const compApplied = mergeOperationView(
      op(4, 'queued', false, { Engine: peer('applied'), Receiver: peer('queued') }),
      op(4, 'queued', false, { Engine: peer('queued'), Receiver: peer('applied') }),
    );
    expect(compApplied).toMatchObject({
      state: 'applied',
      done: true,
      peers: { Engine: { state: 'applied' }, Receiver: { state: 'applied' } },
    });

    // Forced-done terminal record with empty peers (e.g., forgotten-open close) preserves done state
    const forcedDone = mergeOperationView(
      op(5, 'unknown', true, {}),
      op(5, 'queued', false, { Engine: peer('queued') }),
    );
    expect(forcedDone).toMatchObject({
      state: 'unknown',
      done: true,
      peers: { Engine: { state: 'queued' } },
    });

    // Peerless non-done fallback ranks settled > disconnected > queued > sent
    const peerlessRejected = mergeOperationView(
      op(6, 'rejected', false, {}),
      op(6, 'queued', false, {}),
    );
    expect(peerlessRejected).toMatchObject({ state: 'rejected', done: false, peers: {} });
    const peerlessDisc = mergeOperationView(
      op(7, 'queued', false, {}),
      op(7, 'disconnected', false, {}),
    );
    expect(peerlessDisc).toMatchObject({ state: 'disconnected', done: false, peers: {} });
  });

  it('reconcileOperations preserves HTTP disconnected over stale WS queued and keeps watchdog unhealthy detection intact', async () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'secret',
        socket: fake.factory,
        http: http.transport,
        onError: (error) => {
          throw error;
        },
      });
      client.connect();
      const socket = () => fake.sockets[fake.sockets.length - 1];
      socket().open();
      const deliver = createStreamDeliver(socket);
      // Simulation is paused while Engine is still reported connected in variables summary:
      // a healthy queued write would stay `suspended` indefinitely while paused, whereas
      // `peers['Engine'].state === 'disconnected'` forces `armed-unhealthy` and fires after timeoutMs.
      await deliver(
        makeVarHello(
          makeVarSession('1', {
            variables: variables('ready'),
            launcher_state: HOLDING_STATE,
          }),
        ),
        synced('1'),
      );

      const enqueueP = client.variables.enqueue({ Engine: { 'engine.offset': 50 } });
      const [req] = http.requests.splice(0);
      req.flush({
        run_id: '1',
        operation: 10,
        all_queued: false,
        operation_record: {
          seq: 10,
          state: 'queued',
          done: false,
          peers: {
            Engine: {
              state: 'disconnected',
              applied_at_ms: null,
              late: false,
              reason: 'ECU dropped before step',
              applied_writes: null,
              failed_write: null,
            },
          },
        },
      });
      const queued = await enqueueP;

      // Stale WS `queued` arrives after HTTP `disconnected` -> must NOT rewind Engine to `queued`.
      await deliver(operation(10, 'queued', false));

      const appliedErrP = queued.applied({ timeoutMs: 200 }).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(200);
      const err = await appliedErrP;
      expect(err).toBeInstanceOf(WriteError);
      expect(err).toMatchObject({
        kind: 'no-answer',
        operation: {
          seq: 10,
          state: 'queued',
          done: false,
          peers: {
            Engine: {
              state: 'disconnected',
              reason: 'ECU dropped before step',
            },
          },
        },
      });
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconcileOperations settles complementary partial peers to done=true mixed and rejects via failedWriteError', async () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'secret',
        socket: fake.factory,
        http: http.transport,
        onError: (error) => {
          throw error;
        },
      });
      client.connect();
      const socket = () => fake.sockets[fake.sockets.length - 1];
      socket().open();
      const deliver = createStreamDeliver(socket);
      const twoPeers = makeVariablesSummary(
        [
          {
            name: 'Engine',
            connected: true,
            variables: [makeVarDef('engine.offset', { unit: 'rpm' })],
          },
          {
            name: 'Receiver',
            connected: true,
            variables: [makeVarDef('rx.gain', { unit: '' })],
          },
        ],
        'ready',
      );
      await deliver(
        makeVarHello(makeVarSession('1', { variables: twoPeers, launcher_state: TAKES_WRITES })),
        synced('1'),
      );

      const enqueueP = client.variables.enqueue({
        Engine: { 'engine.offset': 50 },
        Receiver: { 'rx.gain': 2 },
      });
      const [req] = http.requests.splice(0);
      req.flush({
        run_id: '1',
        operation: 11,
        all_queued: false,
        operation_record: {
          seq: 11,
          state: 'queued',
          done: false,
          peers: {
            Engine: peer('queued'),
            Receiver: peer('rejected', {
              reason: 'queue full',
              applied_writes: 0,
              failed_write: 0,
            }),
          },
        },
      });
      const queued = await enqueueP;
      const appliedErrP = queued.applied({ timeoutMs: 2000 }).catch((err: unknown) => err);

      // Complementary WS view settles Engine while still showing Receiver as queued -> merged view is done=true, state='mixed'.
      await deliver({
        type: 'operation',
        run_id: '1',
        seq: 11,
        state: 'queued',
        done: false,
        peers: {
          Engine: peer('applied'),
          Receiver: peer('queued'),
        },
      });

      const err = await appliedErrP;
      expect(err).toBeInstanceOf(WriteError);
      expect(err).toMatchObject({
        kind: 'failed',
        code: 'mixed',
        operation: {
          seq: 11,
          state: 'mixed',
          done: true,
          peers: {
            Engine: { state: 'applied', applied_at_ms: 10 },
            Receiver: {
              state: 'rejected',
              reason: 'queue full',
              applied_writes: 0,
              failed_write: 0,
            },
          },
        },
      });
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves cancelled applied_writes (null, 0, positive) across multi-ECU monotonic merges in both HTTP/WS orders', async () => {
    vi.useFakeTimers();
    try {
      for (const [idx, appliedWrites] of ([null, 0, 1] as const).entries()) {
        const fake = new FakeWebSockets();
        const http = new FakeHttp();
        const client = createClient({
          baseUrl: 'http://127.0.0.1:8765/',
          token: 'secret',
          socket: fake.factory,
          http: http.transport,
          onError: (error) => {
            throw error;
          },
        });
        client.connect();
        const socket = () => fake.sockets[fake.sockets.length - 1];
        socket().open();
        const deliver = createStreamDeliver(socket);
        const twoPeers = makeVariablesSummary(
          [
            {
              name: 'Engine',
              connected: true,
              variables: [makeVarDef('engine.offset', { unit: 'rpm' })],
            },
            {
              name: 'Receiver',
              connected: true,
              variables: [makeVarDef('rx.gain', { unit: '' })],
            },
          ],
          'ready',
        );
        await deliver(
          makeVarHello(makeVarSession('1', { variables: twoPeers, launcher_state: TAKES_WRITES })),
          synced('1'),
        );

        const seq = 30 + idx;
        // Order A: HTTP operation_record arrives with Engine=cancelled(appliedWrites), Receiver=queued;
        // then WS operation settles Receiver=applied -> merged view preserves Engine's exact applied_writes.
        const enqP = client.variables.enqueue({
          Engine: { 'engine.offset': 1 },
          Receiver: { 'rx.gain': 2 },
        });
        const [reqA] = http.requests.splice(0);
        reqA.flush({
          run_id: '1',
          operation: seq,
          all_queued: false,
          operation_record: {
            seq,
            state: 'queued',
            done: false,
            peers: {
              Engine: peer('cancelled', {
                reason: 'the simulation ended',
                applied_writes: appliedWrites,
                failed_write: null,
              }),
              Receiver: peer('queued'),
            },
          },
        });
        const queued = await enqP;
        const appliedErrP = queued.applied({ timeoutMs: 2000 }).catch((e: unknown) => e);
        await deliver({
          type: 'operation',
          run_id: '1',
          seq,
          state: 'mixed',
          done: true,
          peers: {
            Engine: peer('cancelled', {
              reason: 'the simulation ended',
              applied_writes: appliedWrites,
              failed_write: null,
            }),
            Receiver: peer('applied', { applied_at_ms: 20, applied_writes: 1 }),
          },
        });
        const err = (await appliedErrP) as WriteError;
        expect(err).toBeInstanceOf(WriteError);
        expect(err.kind).toBe('failed');
        expect(err.code).toBe('mixed');
        expect(err.phase).toBe('unknown');
        expect(err.message).toContain('partially applied');
        expect(err.message).not.toContain('was not applied');
        expect(err.operation?.peers['Engine']).toMatchObject({
          state: 'cancelled',
          applied_writes: appliedWrites,
          failed_write: null,
        });
        expect(err.operation?.peers['Receiver']).toMatchObject({
          state: 'applied',
          applied_writes: 1,
        });

        // Order B: WS done=true mixed arrives BEFORE HTTP 200 stale queued operation_record -> WS settled peers win.
        const seqB = 40 + idx;
        const enqB = client.variables.enqueue({
          Engine: { 'engine.offset': 3 },
          Receiver: { 'rx.gain': 4 },
        });
        const [reqB] = http.requests.splice(0);
        await deliver({
          type: 'operation',
          run_id: '1',
          seq: seqB,
          state: 'mixed',
          done: true,
          peers: {
            Engine: peer('cancelled', {
              reason: 'the simulation ended',
              applied_writes: appliedWrites,
              failed_write: null,
            }),
            Receiver: peer('applied', { applied_at_ms: 30, applied_writes: 1 }),
          },
        });
        reqB.flush({
          run_id: '1',
          operation: seqB,
          all_queued: true,
          operation_record: {
            seq: seqB,
            state: 'queued',
            done: false,
            peers: {
              Engine: peer('queued'),
              Receiver: peer('queued'),
            },
          },
        });
        const errB = (await enqB.catch((e: unknown) => e)) as WriteError;
        expect(errB).toBeInstanceOf(WriteError);
        expect(errB.message).toContain('partially applied');
        expect(errB.message).not.toContain('was not applied');
        expect(errB.operation?.done).toBe(true);
        expect(errB.operation?.peers['Engine']).toMatchObject({
          state: 'cancelled',
          applied_writes: appliedWrites,
          failed_write: null,
        });
        client.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
