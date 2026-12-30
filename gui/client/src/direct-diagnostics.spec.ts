import { createDirectDiagnostics } from './direct-diagnostics';
import { createFrontWithTransport } from './front';
import { ActionError, type DirectCandidate, type DirectChannel, type DirectStatus } from './index';
import { HttpError, type HttpTransport } from './http';
import {
  ProtocolError,
  readDirectList,
  readDirectPreparation,
  readDirectStarted,
  readDirectStatus,
  readDirectStopResponse,
} from './protocol';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  alreadyRunning,
  helloMsg,
  notRunning,
  ok,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
} from './testing/front-harness';
import { buildProtocolExample } from './testing/protocol-fixtures';

const APP_RESP = (buildProtocolExample('app') as { response: unknown }).response;

const CANDIDATE_A: DirectCandidate = {
  id: 'cand-diag',
  label: 'Diag',
  version: 'aaaaaaaaaaaaaaaa',
};

const CHANNEL_V1: DirectChannel = {
  id: 'ch-v1',
  label: 'virtual:1',
  hw_type: 1,
  hw_index: 0,
  serial: 1001,
  hw_channel: 0,
  busy: false,
  shared: false,
};

const CHANNEL_BUSY: DirectChannel = {
  id: 'ch-busy',
  label: 'virtual:2',
  hw_type: 1,
  hw_index: 0,
  serial: 1001,
  hw_channel: 1,
  busy: true,
  shared: true,
};

function setupOnlineFront(instance = 'inst-1') {
  const http = new FakeHttp();
  const sockets = new FakeWebSockets();
  const front = createFrontWithTransport({
    baseUrl: 'http://127.0.0.1:8765/',
    token: 'secret-token',
    http: http.transport,
    socket: sockets.factory,
    batchMs: 0,
  });
  const sock = sockets.last();
  sock.open();
  sock.send({
    ...helloMsg({ instance, session: null, allowed: serverAllowed(1, startOk, notRunning) }),
    stream_seq: 1,
  });
  sock.send({ type: 'synced', run_id: null, last_seq: null, stream_seq: 2 });
  return { http, sockets, front, sock };
}

function sendRunningSession(
  sock: ReturnType<FakeWebSockets['last']>,
  runId: string,
  streamSeq: number,
) {
  sock.send({
    type: 'session',
    stream_seq: streamSeq,
    session: summary({ launcher_state: stateEvent(1), state: 'running' }, runId),
    allowed: serverAllowed(1, alreadyRunning, ok),
  });
}

function sendEndedSession(
  sock: ReturnType<FakeWebSockets['last']>,
  runId: string,
  streamSeq: number,
) {
  sock.send({
    type: 'session',
    stream_seq: streamSeq,
    session: summary(
      {
        state: 'ended',
        outcome: 'stopped',
        finished_at: 1000,
        launcher_state: stateEvent(2, { phase: 'ended' }),
      },
      runId,
    ),
    allowed: serverAllowed(2, startOk, notRunning),
  });
}

function flushOpenLoad(
  http: FakeHttp,
  instance = 'inst-1',
  candidates: DirectCandidate[] = [CANDIDATE_A],
  targets: DirectStatus['targets'] = [],
) {
  http.expectOne('api/direct/candidates').flush({ instance, candidates });
  http.expectOne('api/direct').flush({ instance, targets });
}

describe('direct Vector XL protocol readers', () => {
  it('accepts valid payloads and allows open DirectTargetState extensions', () => {
    expect(readDirectList({ instance: 'inst-1', candidates: [CANDIDATE_A] })).toEqual({
      instance: 'inst-1',
      candidates: [CANDIDATE_A],
    });
    expect(
      readDirectPreparation({ version: 'prep-1', peer: 'Diag', channels: [CHANNEL_V1] }),
    ).toEqual({ version: 'prep-1', peer: 'Diag', channels: [CHANNEL_V1] });
    expect(readDirectStarted({ instance: 'inst-1', target: 'D1' })).toEqual({
      instance: 'inst-1',
      target: 'D1',
    });
    expect(
      readDirectStatus({
        instance: 'inst-1',
        targets: [
          {
            target: 'D1',
            peer: 'Diag',
            channel: 'virtual:1',
            state: 'future-state',
            result: null,
            shared_bus: false,
          },
        ],
      }).targets[0].state,
    ).toBe('future-state');
    expect(
      readDirectStopResponse({
        instance: 'inst-1',
        results: [{ target: 'D1', request: 'sent', release: 'released', reason: null }],
      }).results[0].release,
    ).toBe('released');
  });

  it('rejects malformed payloads strictly with ProtocolError', () => {
    expect(() => readDirectList({ instance: '', candidates: [] })).toThrow(ProtocolError);
    expect(() =>
      readDirectPreparation({
        version: 'v1',
        peer: 'Diag',
        channels: [{ ...CHANNEL_V1, hw_type: 1.5 }],
      }),
    ).toThrow(ProtocolError);
    expect(() => readDirectStarted({ instance: 'inst-1' })).toThrow(ProtocolError);
    expect(() =>
      readDirectStopResponse({
        instance: 'inst-1',
        results: [{ target: 'D1', request: 'bogus', release: 'released', reason: null }],
      }),
    ).toThrow(ProtocolError);
    expect(() =>
      readDirectStopResponse({
        instance: 'inst-1',
        results: [{ target: 'D1', request: 'sent', release: 'gone', reason: null }],
      }),
    ).toThrow(ProtocolError);
  });
});

describe('Front.direct HTTP contract and safety', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('validates arguments pre-send and enforces exact stop-all batch confirmation without retry', async () => {
    vi.useFakeTimers();
    const { http, front } = setupOnlineFront();
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/app').flush(APP_RESP);

    await expect(
      front.direct.prepare({ instance: '', id: 'a', version: 'v' }),
    ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    await expect(
      front.direct.stopAll({ instance: 'inst-1', targets: ['D1', 'D1'] }),
    ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    http.expectNone('api/direct/prepare');
    http.expectNone('api/direct/stop-all');

    // Wrong instance in stop-all reply -> unconfirmed-batch (unknown), never retried
    const badInstance = front.direct.stopAll({ instance: 'inst-1', targets: ['D1'] });
    http.expectOne('api/direct/stop-all').flush({
      instance: 'inst-2',
      results: [{ target: 'D1', request: 'sent', release: 'released', reason: null }],
    });
    await expect(badInstance).rejects.toMatchObject({
      code: 'unconfirmed-batch',
      outcome: 'unknown',
    });

    // Missing target in stop-all reply -> unconfirmed-batch (unknown)
    const missingTarget = front.direct.stopAll({ instance: 'inst-1', targets: ['D1', 'D2'] });
    http.expectOne('api/direct/stop-all').flush({
      instance: 'inst-1',
      results: [{ target: 'D1', request: 'sent', release: 'released', reason: null }],
    });
    await expect(missingTarget).rejects.toMatchObject({
      code: 'unconfirmed-batch',
      outcome: 'unknown',
    });

    // 409 with mutated:false -> refused; network timeout -> unknown; status.problem untouched
    const refused = front.direct.start({ instance: 'inst-1', id: 'ch-v1', version: 'prep-1' });
    http.expectOne('api/direct/start').flush(
      {
        error: {
          code: 'selection-stale',
          message: 'refresh direct selection',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(refused).rejects.toMatchObject({
      code: 'selection-stale',
      outcome: 'refused',
    });

    const unknown = front.direct.start({ instance: 'inst-1', id: 'ch-v1', version: 'prep-1' });
    http.expectOne('api/direct/start').fail(HttpError.noAnswer('POST', 'api/direct/start', 35_000));
    await expect(unknown).rejects.toMatchObject({ outcome: 'unknown' });
    expect(front.status.get().problem).toBeNull();
    http.verify();

    front.close();
    await expect(front.direct.candidates()).rejects.toMatchObject({
      code: 'closed',
      outcome: 'refused',
    });
  });
});

describe('createDirectDiagnostics on-demand controller', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes candidate->prepare->start->confirm->stop->re-acquire without any SIL Run and runs zero polling timers', async () => {
    vi.useFakeTimers();
    const { http, front } = setupOnlineFront('inst-1');
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/app').flush(APP_RESP);

    const direct = createDirectDiagnostics(front);
    expect(direct.get().open).toBe(false);
    expect(direct.get().current).toBe(false);
    http.verify();

    // 1. Open -> loads candidates + status once
    const openPromise = direct.setOpen(true);
    flushOpenLoad(http, 'inst-1', [CANDIDATE_A], []);
    const opened = await openPromise;
    expect(opened.open).toBe(true);
    expect(opened.current).toBe(true);
    expect(opened.candidates).toEqual([CANDIDATE_A]);
    expect(opened.targets).toEqual([]);
    expect(opened.lastRefreshTrigger).toBe('open');
    expect(front.status.get().run).toBe('none');

    // On-demand guarantee: advancing 60 seconds fires ZERO background HTTP polls
    await vi.advanceTimersByTimeAsync(60_000);
    http.verify();

    // 2. Prepare -> one-shot channels
    const prepPromise = direct.prepare(CANDIDATE_A);
    expect(direct.get().preparing).toBe(true);
    http.expectOne('api/direct/prepare').flush({
      version: 'prep-1',
      peer: 'Diag',
      channels: [CHANNEL_V1, CHANNEL_BUSY],
    });
    const prepared = await prepPromise;
    expect(prepared.preparation.version).toBe('prep-1');
    expect(direct.get().prepared?.preparation.channels).toHaveLength(2);

    // Busy channel is refused locally without HTTP
    await expect(direct.start('ch-busy')).rejects.toMatchObject({
      code: 'channel-busy',
      outcome: 'refused',
    });
    http.expectNone('api/direct/start');

    // 3. Start consumes preparation synchronously (second immediate call refused, zero duplicate HTTP)
    const startPromise = direct.start('ch-v1', { version: 'prep-1' });
    expect(direct.get().prepared).toBeNull();
    expect(direct.get().starting).toBe(true);
    await expect(direct.start('ch-v1')).rejects.toMatchObject({
      code: 'busy',
      outcome: 'refused',
    });
    const startReq = http.expectOne('api/direct/start');
    expect(startReq.request.body).toEqual({
      instance: 'inst-1',
      version: 'prep-1',
      id: 'ch-v1',
    });
    startReq.flush({ instance: 'inst-1', target: 'D1' });
    await vi.advanceTimersByTimeAsync(0);
    // Action completion triggers exactly one status refresh
    http.expectOne('api/direct').flush({
      instance: 'inst-1',
      targets: [
        {
          target: 'D1',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    });
    const started = await startPromise;
    expect(started).toEqual({ instance: 'inst-1', target: 'D1' });
    expect(direct.get().targets).toHaveLength(1);
    expect(direct.get().targets[0].target).toBe('D1');
    expect(direct.get().lastRefreshTrigger).toBe('action');

    // 4. Stop-all distinguishes request vs release; released allows re-acquire
    const plan = direct.get().stopPlan!;
    expect(plan.targets).toEqual(['D1']);
    expect(plan.run).toBeNull();
    const stopPromise = direct.stopAll({ plan });
    const stopReq = http.expectOne('api/direct/stop-all');
    expect(stopReq.request.body).toEqual({ instance: 'inst-1', targets: ['D1'] });
    stopReq.flush({
      instance: 'inst-1',
      results: [{ target: 'D1', request: 'sent', release: 'released', reason: null }],
    });
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/direct').flush({ instance: 'inst-1', targets: [] });
    const outcome = await stopPromise;
    expect(outcome.allDirectReleased).toBe(true);
    expect(direct.get().targets).toEqual([]);

    // 5. Re-acquire cleanly
    const prep2Promise = direct.prepare(CANDIDATE_A);
    http.expectOne('api/direct/prepare').flush({
      version: 'prep-2',
      peer: 'Diag',
      channels: [CHANNEL_V1],
    });
    await prep2Promise;
    const start2Promise = direct.start('ch-v1');
    http.expectOne('api/direct/start').flush({ instance: 'inst-1', target: 'D2' });
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/direct').flush({
      instance: 'inst-1',
      targets: [
        {
          target: 'D2',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    });
    expect((await start2Promise).target).toBe('D2');

    // Still zero background polls after 60s
    await vi.advanceTimersByTimeAsync(60_000);
    http.verify();
    direct.close();
    front.close();
  });

  it('never treats stop acceptance as release completion when release is remaining/unreleased', async () => {
    vi.useFakeTimers();
    const { http, front } = setupOnlineFront('inst-1');
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/app').flush(APP_RESP);

    const direct = createDirectDiagnostics(front);
    const openPromise = direct.setOpen(true);
    flushOpenLoad(
      http,
      'inst-1',
      [CANDIDATE_A],
      [
        {
          target: 'D1',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    );
    await openPromise;

    const stopPromise = direct.stopAll();
    http.expectOne('api/direct/stop-all').flush({
      instance: 'inst-1',
      results: [
        {
          target: 'D1',
          request: 'sent',
          release: 'remaining',
          reason: 'child still releasing XL handle',
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/direct').flush({
      instance: 'inst-1',
      targets: [
        {
          target: 'D1',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'unreleased',
          result: null,
          shared_bus: false,
        },
      ],
    });
    const outcome = await stopPromise;
    expect(outcome.direct?.results[0].request).toBe('sent');
    expect(outcome.direct?.results[0].release).toBe('remaining');
    expect(outcome.allDirectReleased).toBe(false);
    expect(direct.get().targets[0].state).toBe('unreleased');

    direct.close();
    front.close();
  });

  it('keeps direct target alive across normal SIL Run end, and stops Run + direct independently when includeRun is true', async () => {
    vi.useFakeTimers();
    const { http, front, sock } = setupOnlineFront('inst-1');
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/app').flush(APP_RESP);

    const direct = createDirectDiagnostics(front);
    const openPromise = direct.setOpen(true);
    flushOpenLoad(
      http,
      'inst-1',
      [CANDIDATE_A],
      [
        {
          target: 'D1',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    );
    await openPromise;

    // Normal SIL Run starts and ends -> direct target D1 remains intact with zero direct stop calls
    sendRunningSession(sock, 'inst-1-1', 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(direct.get().stopPlan?.run).toEqual({ instance: 'inst-1', run_id: 'inst-1-1' });
    expect(direct.get().targets[0].target).toBe('D1');

    sendEndedSession(sock, 'inst-1-1', 4);
    await vi.advanceTimersByTimeAsync(0);
    expect(direct.get().stopPlan?.run).toBeNull();
    expect(direct.get().targets[0].target).toBe('D1');
    http.verify();

    // New SIL Run starts; stopAll({ includeRun: true }) runs Run stop & direct stop in parallel independently:
    // refused Run stop (409) does NOT prevent direct stop from succeeding and releasing D1!
    sendRunningSession(sock, 'inst-1-2', 5);
    await vi.advanceTimersByTimeAsync(0);

    const bothPromise = direct.stopAll({ includeRun: true });
    const runStopReq = http.expectOne('api/stop-session');
    const directStopReq = http.expectOne('api/direct/stop-all');
    runStopReq.flush(
      {
        error: {
          code: 'session-changed',
          message: 'run already changed',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    directStopReq.flush({
      instance: 'inst-1',
      results: [{ target: 'D1', request: 'sent', release: 'released', reason: null }],
    });
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/direct').flush({ instance: 'inst-1', targets: [] });

    const outcome = await bothPromise;
    expect(outcome.runIncluded).toBe(true);
    expect(outcome.runStopped).toBe(false);
    expect(outcome.runError).toBeInstanceOf(ActionError);
    expect(outcome.runError?.outcome).toBe('refused');
    expect(outcome.directError).toBeNull();
    expect(outcome.allDirectReleased).toBe(true);
    expect(direct.get().targets).toEqual([]);

    direct.close();
    front.close();
  });

  it('discards stale/out-of-order responses, cancels preparation cleanly, and reloads on reconnect (only while open)', async () => {
    vi.useFakeTimers();
    const { http, sockets, front, sock } = setupOnlineFront('inst-1');
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/app').flush(APP_RESP);

    const direct = createDirectDiagnostics(front);
    const openPromise = direct.setOpen(true);
    flushOpenLoad(http, 'inst-1', [CANDIDATE_A], []);
    await openPromise;

    // Out-of-order status responses: slow refresh #1 resolves AFTER fresh refresh #2 -> #1 discarded
    const r1 = direct.refresh();
    const req1 = http.expectOne('api/direct');
    const r2 = direct.refresh();
    const req2 = http.expectOne('api/direct');
    req2.flush({
      instance: 'inst-1',
      targets: [
        {
          target: 'D2',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    });
    await r2;
    req1.flush({ instance: 'inst-1', targets: [] });
    await r1;
    expect(direct.get().targets.map((t) => t.target)).toEqual(['D2']);

    // Superseded/cancelled prepare resolves late -> discarded and rejected
    const stalePrep = direct.prepare(CANDIDATE_A);
    const prepReq = http.expectOne('api/direct/prepare');
    direct.cancel();
    prepReq.flush({ version: 'prep-stale', peer: 'Diag', channels: [CHANNEL_V1] });
    await expect(stalePrep).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });
    expect(direct.get().prepared).toBeNull();

    // Server restart (inst-1 -> inst-2) while OPEN triggers exactly one reconnect load
    sock.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(direct.get().ready).toBe(false);
    expect(direct.get().current).toBe(false);

    // Trigger reconnect
    await vi.advanceTimersByTimeAsync(2000);
    const sock2 = sockets.last();
    sock2.open();
    sock2.send({
      ...helloMsg({
        instance: 'inst-2',
        session: null,
        allowed: serverAllowed(1, startOk, notRunning),
      }),
      stream_seq: 1,
    });
    sock2.send({ type: 'synced', run_id: null, last_seq: null, stream_seq: 2 });
    await vi.advanceTimersByTimeAsync(0);
    // Reconnect re-fetches /api/direct/candidates + /api/direct (Controller)
    flushOpenLoad(http, 'inst-2', [CANDIDATE_A], []);
    await vi.advanceTimersByTimeAsync(0);
    expect(direct.get().instance).toBe('inst-2');
    expect(direct.get().current).toBe(true);
    expect(direct.get().lastRefreshTrigger).toBe('reconnect');
    expect(direct.get().targets).toEqual([]);

    // Collapse panel -> reconnect while CLOSED sends ZERO direct HTTP requests
    await direct.setOpen(false);
    sock2.close();
    await vi.advanceTimersByTimeAsync(2000);
    const sock3 = sockets.last();
    sock3.open();
    sock3.send({
      ...helloMsg({
        instance: 'inst-3',
        session: null,
        allowed: serverAllowed(1, startOk, notRunning),
      }),
      stream_seq: 1,
    });
    sock3.send({ type: 'synced', run_id: null, last_seq: null, stream_seq: 2 });
    await vi.advanceTimersByTimeAsync(0);
    http.expectNone('api/direct/candidates');
    http.expectNone('api/direct');
    // Stale inst-2 state is NOT marked current when session moved to inst-3
    expect(direct.get().current).toBe(false);

    direct.close();
    front.close();
  });

  it('documents multi-screen reflection delay honestly: stale stop gets 409 without retry, manual refresh catches up', async () => {
    vi.useFakeTimers();
    const { http, front } = setupOnlineFront('inst-1');
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/app').flush(APP_RESP);

    const direct = createDirectDiagnostics(front);
    const openPromise = direct.setOpen(true);
    flushOpenLoad(
      http,
      'inst-1',
      [CANDIDATE_A],
      [
        {
          target: 'D2',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    );
    await openPromise;

    // Another screen replaces D2 with D3 behind our back; on-demand SDK does not poll.
    await vi.advanceTimersByTimeAsync(10_000);
    http.verify();
    expect(direct.get().targets.map((t) => t.target)).toEqual(['D2']);

    // Submitting stale stopPlan for D2 receives server 409 selection-stale, never retries, and refreshes to D3
    const staleStopPromise = direct.stopAll();
    const req = http.expectOne('api/direct/stop-all');
    expect(req.request.body).toEqual({ instance: 'inst-1', targets: ['D2'] });
    req.flush(
      {
        error: {
          code: 'selection-stale',
          message: 'refresh the direct diagnostic targets',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/direct').flush({
      instance: 'inst-1',
      targets: [
        {
          target: 'D3',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    });
    const outcome = await staleStopPromise;
    expect(outcome.directError?.code).toBe('selection-stale');
    expect(outcome.directError?.outcome).toBe('refused');
    expect(outcome.allDirectReleased).toBe(false);
    expect(direct.get().targets.map((t) => t.target)).toEqual(['D3']);
    http.verify();

    direct.close();
    front.close();
  });

  it('supports a minimal custom GUI panel with clean disposal and exact on-demand request counts', async () => {
    vi.useFakeTimers();
    const { http, front } = setupOnlineFront('inst-1');
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/app').flush(APP_RESP);

    // Minimal custom GUI binding (~15 lines): subscribes, opens, prepares, starts, stops, disposes
    const renders: { targets: number; current: boolean; trigger: string | null }[] = [];
    const ctrl = createDirectDiagnostics(front);
    const unsub = ctrl.subscribe((snap) => {
      renders.push({
        targets: snap.targets.length,
        current: snap.current,
        trigger: snap.lastRefreshTrigger,
      });
    });

    const openP = ctrl.setOpen(true);
    flushOpenLoad(http, 'inst-1', [CANDIDATE_A], []);
    await openP;

    const prepP = ctrl.prepare(CANDIDATE_A);
    http.expectOne('api/direct/prepare').flush({
      version: 'prep-custom',
      peer: 'Diag',
      channels: [CHANNEL_V1],
    });
    await prepP;

    const startP = ctrl.start('ch-v1');
    http.expectOne('api/direct/start').flush({ instance: 'inst-1', target: 'D1' });
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/direct').flush({
      instance: 'inst-1',
      targets: [
        {
          target: 'D1',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    });
    await startP;

    const stopP = ctrl.stopAll();
    http.expectOne('api/direct/stop-all').flush({
      instance: 'inst-1',
      results: [{ target: 'D1', request: 'sent', release: 'released', reason: null }],
    });
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/direct').flush({ instance: 'inst-1', targets: [] });
    await stopP;

    unsub();
    ctrl.close();
    expect(ctrl.get().closed).toBe(true);
    const countAfterClose = renders.length;
    await expect(ctrl.refresh()).rejects.toMatchObject({ code: 'closed', outcome: 'refused' });
    expect(renders.length).toBe(countAfterClose);
    expect(renders.some((r) => r.targets === 1 && r.current)).toBe(true);
    expect(renders.at(-1)).toMatchObject({ targets: 0, trigger: 'action' });
    http.verify();
    front.close();
  });

  it('retains snapshot.lastError after post-action status refresh when start() or stopAll() fails', async () => {
    vi.useFakeTimers();
    const { http, front } = setupOnlineFront('inst-1');
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/app').flush(APP_RESP);

    const direct = createDirectDiagnostics(front);
    const openP = direct.setOpen(true);
    flushOpenLoad(http, 'inst-1', [CANDIDATE_A], []);
    await openP;

    // 1) start() fails with 502 launcher-start (mutated: true -> unknown), follow-up GET api/direct succeeds
    const prepP = direct.prepare(CANDIDATE_A);
    http.expectOne('api/direct/prepare').flush({
      version: 'prep-err',
      peer: 'Diag',
      channels: [CHANNEL_V1],
    });
    await prepP;

    const startP = direct.start('ch-v1');
    http.expectOne('api/direct/start').flush(
      {
        error: {
          code: 'launcher-start',
          message: 'diagnostic exited before ready',
          detail: { target: 'D1', mutated: true },
        },
      },
      { status: 502, statusText: 'Bad Gateway' },
    );
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/direct').flush({
      instance: 'inst-1',
      targets: [
        {
          target: 'D1',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'unreleased',
          result: null,
          shared_bus: false,
        },
      ],
    });
    await expect(startP).rejects.toMatchObject({
      code: 'launcher-start',
      outcome: 'unknown',
    });
    expect(direct.get().lastError).toMatchObject({
      code: 'launcher-start',
      outcome: 'unknown',
    });
    expect(direct.get().targets[0].state).toBe('unreleased');

    // 2) stopAll() fails with 409 selection-stale, follow-up GET api/direct succeeds -> lastError retained
    const stopP = direct.stopAll();
    http.expectOne('api/direct/stop-all').flush(
      {
        error: {
          code: 'selection-stale',
          message: 'refresh targets',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/direct').flush({
      instance: 'inst-1',
      targets: [
        {
          target: 'D2',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    });
    const out = await stopP;
    expect(out.directError?.code).toBe('selection-stale');
    expect(direct.get().lastError).toMatchObject({
      code: 'selection-stale',
      outcome: 'refused',
    });

    // Manual refresh subsequently clears lastError
    const refP = direct.refresh();
    http.expectOne('api/direct').flush({
      instance: 'inst-1',
      targets: [
        {
          target: 'D2',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    });
    await refP;
    expect(direct.get().lastError).toBeNull();

    direct.close();
    front.close();
  });

  it('rejects invalid options pre-send with zero state mutation, zero consumed preparation, and zero Run stop', async () => {
    vi.useFakeTimers();
    const { http, front, sock } = setupOnlineFront('inst-1');
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('api/app').flush(APP_RESP);

    const direct = createDirectDiagnostics(front);
    const openP = direct.setOpen(true);
    flushOpenLoad(
      http,
      'inst-1',
      [CANDIDATE_A],
      [
        {
          target: 'D1',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    );
    await openP;
    sendRunningSession(sock, 'inst-1-1', 3);
    await vi.advanceTimersByTimeAsync(0);

    const prepP = direct.prepare(CANDIDATE_A);
    http.expectOne('api/direct/prepare').flush({
      version: 'prep-keep',
      peer: 'Diag',
      channels: [CHANNEL_V1],
    });
    await prepP;

    // Invalid timeoutMs on prepare, start, stopAll must NOT mutate prepared or stop the active SIL Run
    await expect(direct.prepare(CANDIDATE_A, { timeoutMs: -1 })).rejects.toMatchObject({
      code: 'invalid-argument',
      outcome: 'refused',
    });
    expect(direct.get().prepared?.preparation.version).toBe('prep-keep');

    await expect(direct.start('ch-v1', { timeoutMs: 0 })).rejects.toMatchObject({
      code: 'invalid-argument',
      outcome: 'refused',
    });
    expect(direct.get().prepared?.preparation.version).toBe('prep-keep');

    await expect(direct.stopAll({ includeRun: true, timeoutMs: Number.NaN })).rejects.toMatchObject(
      {
        code: 'invalid-argument',
        outcome: 'refused',
      },
    );
    await expect(direct.stopAll({ plan: null as unknown as never })).rejects.toMatchObject({
      code: 'invalid-argument',
      outcome: 'refused',
    });
    expect(direct.get().prepared?.preparation.version).toBe('prep-keep');
    expect(direct.get().stopping).toBe(false);
    http.expectNone('api/stop-session');
    http.expectNone('api/direct/stop-all');
    http.expectNone('api/direct/start');
    http.expectNone('api/direct');
    http.verify();

    direct.close();
    front.close();
  });

  it('handles overlapping load() superseded by refresh() cleanly under a signal-aware HTTP transport', async () => {
    vi.useFakeTimers();
    const pending: {
      path: string;
      aborted: boolean;
      resolve: (body: unknown) => void;
    }[] = [];
    const transport: HttpTransport = (req, done) => {
      let settled = false;
      const entry = {
        path: req.path,
        aborted: false,
        resolve: (body: unknown) => {
          if (settled) return;
          settled = true;
          done({ ok: true, body });
        },
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        entry.aborted = true;
        done({ ok: false, error: new HttpError(0, 'aborted', null) });
      };
      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener('abort', onAbort, { once: true });
      pending.push(entry);
    };

    const sockets = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'secret-token',
      http: transport,
      socket: sockets.factory,
      batchMs: 0,
    });
    const sock = sockets.last();
    sock.open();
    sock.send({
      ...helloMsg({
        instance: 'inst-1',
        session: null,
        allowed: serverAllowed(1, startOk, notRunning),
      }),
      stream_seq: 1,
    });
    sock.send({ type: 'synced', run_id: null, last_seq: null, stream_seq: 2 });
    await vi.advanceTimersByTimeAsync(0);
    pending.shift()!.resolve(APP_RESP);

    const direct = createDirectDiagnostics(front);
    const loadP = direct.load();
    const status1 = pending.find((p) => p.path === 'api/direct')!;
    const cand1 = pending.find((p) => p.path === 'api/direct/candidates')!;
    // Start a newer refresh while load() is in flight -> aborts status1 via AbortSignal
    const refreshP = direct.refresh();
    expect(status1.aborted).toBe(true);
    const status2 = pending.filter((p) => p.path === 'api/direct').at(-1)!;
    expect(status2.aborted).toBe(false);

    status2.resolve({
      instance: 'inst-1',
      targets: [
        {
          target: 'D1',
          peer: 'Diag',
          channel: 'virtual:1',
          state: 'running',
          result: null,
          shared_bus: false,
        },
      ],
    });
    cand1.resolve({ instance: 'inst-1', candidates: [CANDIDATE_A] });

    await expect(refreshP).resolves.toMatchObject({ stale: false, lastError: null });
    await expect(loadP).resolves.toMatchObject({ current: true, lastError: null });
    expect(direct.get().current).toBe(true);
    expect(direct.get().lastError).toBeNull();
    expect(direct.get().targets.map((t) => t.target)).toEqual(['D1']);

    direct.close();
    front.close();
  });

  it('avoids redundant reconnect load when created with { open: true } before initial WS hello+synced', async () => {
    vi.useFakeTimers();
    const http = new FakeHttp();
    const sockets = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'secret-token',
      http: http.transport,
      socket: sockets.factory,
      batchMs: 0,
    });
    const direct = createDirectDiagnostics(front, { open: true });
    http.expectOne('api/app').flush(APP_RESP);
    flushOpenLoad(http, 'inst-1', [CANDIDATE_A], []);
    await vi.advanceTimersByTimeAsync(0);

    const sock = sockets.last();
    sock.open();
    sock.send({
      ...helloMsg({
        instance: 'inst-1',
        session: null,
        allowed: serverAllowed(1, startOk, notRunning),
      }),
      stream_seq: 1,
    });
    sock.send({ type: 'synced', run_id: null, last_seq: null, stream_seq: 2 });
    await vi.advanceTimersByTimeAsync(0);

    // Already current for inst-1 -> zero duplicate cold-start fetch
    expect(direct.get().current).toBe(true);
    http.expectNone('api/direct/candidates');
    http.expectNone('api/direct');

    direct.close();
    front.close();
  });
});
