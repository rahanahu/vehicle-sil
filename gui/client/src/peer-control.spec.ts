// Unit tests for peer-control protocol, RunHandle/FrontRun startPeer/stopPeer,
// generation-change stale sample invalidation, and single-slot PeerOpTracker state machine.
import { ActionError, type PeerStartResponse, type PeerStopResponse } from './index';
import {
  buildPeerStartPath,
  buildPeerStopPath,
  readPeerStartResponse,
  readPeerStopResponse,
} from './protocol';
import { createPeerOpTracker, parseExplicitInitialInputs } from './peer-control-state';
import { ANSWER_MS, refusal, stateEvent, summary, useFrontHarness } from './testing/front-harness';

const h = useFrontHarness();

function makePeersVars(
  peers: {
    name: string;
    connected: boolean;
    step0_eligible?: boolean;
    incarnation?: string;
    connection_id?: number;
    variables?: Record<string, unknown>[];
  }[],
  runId = '1',
) {
  return {
    type: 'variables',
    run_id: runId,
    variables: {
      state: 'ready',
      reason: null,
      initial: { state: 'ready' },
      peers_omitted: 0,
      variables_omitted: 0,
      operations: [],
      operations_from_seq: 0,
      peers: peers.map((p) => ({
        name: p.name,
        connected: p.connected,
        step0_eligible: p.step0_eligible ?? true,
        ...(p.incarnation !== undefined ? { incarnation: p.incarnation } : {}),
        ...(p.connection_id !== undefined ? { connection_id: p.connection_id } : {}),
        variables: p.variables ?? [
          {
            name: 'u',
            type: 'integer',
            role: 'input',
            writable: true,
            builtin: false,
            unit: '',
            description: '',
            min: 0,
            max: 100,
            step: 1,
            enum: null,
            availability: 'active',
          },
        ],
      })),
    },
  };
}

describe('peer-control protocol builders and readers', () => {
  it('builds URL-encoded peer start/stop paths and validates wire responses', () => {
    expect(buildPeerStartPath('run/1')).toBe('api/runs/run%2F1/peers/start');
    expect(buildPeerStopPath('run 2')).toBe('api/runs/run%202/peers/stop');

    const started: PeerStartResponse = readPeerStartResponse({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 4,
      incarnation: 'inc-2',
    });
    expect(started).toEqual({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 4,
      incarnation: 'inc-2',
    });

    const stopped: PeerStopResponse = readPeerStopResponse({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 4,
      incarnation: 'inc-2',
      forced: false,
    });
    expect(stopped).toEqual({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 4,
      incarnation: 'inc-2',
      forced: false,
    });

    expect(() =>
      readPeerStartResponse({
        instance: 'inst-1',
        run_id: '1',
        peer: 'Brake',
        connection_id: 0,
        incarnation: 'inc-2',
      }),
    ).toThrow();
    expect(() =>
      readPeerStopResponse({
        instance: 'inst-1',
        run_id: '1',
        peer: 'Brake',
        connection_id: 4,
        incarnation: '',
        forced: false,
      }),
    ).toThrow();
  });
});

describe('RunHandle and FrontRun startPeer / stopPeer', () => {
  it('validates arguments before transport with zero HTTP calls', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 2 }]),
    );
    const run = rig.front.run.current()!;

    await expect(run.startPeer('')).rejects.toMatchObject({
      code: 'invalid-argument',
      outcome: 'refused',
    });
    await expect(run.startPeer('Brake\nBad')).rejects.toMatchObject({
      code: 'invalid-argument',
      outcome: 'refused',
    });
    await expect(
      run.startPeer('Brake', {
        resetInputs: ['u'],
        initialInputs: { u: 10 },
      }),
    ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    await expect(
      run.startPeer('Brake', {
        resetInputs: ['u'],
        keepInputs: ['u'],
      }),
    ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    await expect(
      run.startPeer('Brake', { extra: true } as unknown as Record<string, unknown>),
    ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });
    await expect(run.stopPeer('UnknownPeer')).rejects.toMatchObject({
      code: 'missing-target',
      outcome: 'refused',
    });
    await expect(
      run.stopPeer('Brake', { peerTarget: { incarnation: '', connection_id: 1 } }),
    ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    expect(rig.http.requests).toHaveLength(0);
  });

  it('sends reset/keep/explicit startPeer bodies and pins stopPeer without silent rebinding', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 2 }]),
    );
    const run = rig.front.run.current()!;

    // Explicit peerTarget stays pinned to inc-1/2 even after WS advances to inc-2/5.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 5 }]),
    );
    const stopP = run.stopPeer('Brake', {
      peerTarget: { incarnation: 'inc-1', connection_id: 2 },
    });
    const stopReq = rig.http.expectOne('api/runs/1/peers/stop');
    expect(stopReq.request.body).toEqual({
      instance: 'x',
      target: { peer: 'Brake', incarnation: 'inc-1', connection_id: 2 },
    });
    stopReq.flush(
      {
        error: {
          code: 'connection-mismatch',
          message: 'connection mismatch',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(stopP).rejects.toMatchObject({
      code: 'connection-mismatch',
      outcome: 'refused',
    });

    // Keep inputs passes keep_inputs: 'all' to server verbatim.
    const startP = rig.front.run.startPeer('Brake', {
      keepInputs: 'all',
      resetInputs: ['starter'],
      initialInputs: { voltage: 22 },
      timeoutMs: 5000,
    });
    const startReq = rig.http.expectOne('api/runs/1/peers/start');
    expect(startReq.request.body).toEqual({
      instance: 'x',
      peer: 'Brake',
      keep_inputs: 'all',
      reset_inputs: ['starter'],
      initial_inputs: { voltage: 22 },
      timeout_ms: 5000,
    });
    startReq.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 6,
      incarnation: 'inc-3',
    });
    await expect(startP).resolves.toEqual({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 6,
      incarnation: 'inc-3',
    });
  });

  it('preserves server 409 launcher-unsupported (refused) and 504 mutated:true (unknown) with zero auto-retry', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: false, incarnation: '', connection_id: 0 }]),
    );
    const run = rig.front.run.current()!;

    const p1 = run.startPeer('Brake');
    rig.http.expectOne('api/runs/1/peers/start').flush(
      {
        error: {
          code: 'launcher-unsupported',
          message: 'peer control unsupported',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(p1).rejects.toMatchObject({
      code: 'launcher-unsupported',
      outcome: 'refused',
    });

    const p2 = run.startPeer('Brake');
    rig.http.expectOne('api/runs/1/peers/start').flush(
      {
        error: {
          code: 'peer-start-timeout',
          message: 'peer start timed out',
          detail: { mutated: true },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await expect(p2).rejects.toMatchObject({
      code: 'peer-start-timeout',
      outcome: 'unknown',
    });
    expect(rig.http.requests).toHaveLength(0);
  });

  it('rejects peer control on a replaced RunHandle without sending HTTP', async () => {
    const rig = await h.running();
    const run1 = rig.front.run.current()!;
    await rig.deliver({
      type: 'session',
      session: summary({ launcher_state: stateEvent(1) }, '2'),
    });
    await expect(run1.startPeer('Brake')).rejects.toMatchObject({
      code: 'session-changed',
      outcome: 'refused',
    });
    expect(rig.http.requests).toHaveLength(0);
  });
});

describe('stale sample invalidation on peer incarnation change', () => {
  it('clears cached readings for a restarted peer only, while preserving same-generation reconnects and other peers', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 },
      ]),
    );
    const engVar = rig.front.variable('Engine.u');
    const brkVar = rig.front.variable('Brake.u');
    const offEng = engVar.subscribe(() => undefined);
    const offBrk = brkVar.subscribe(() => undefined);
    await Promise.resolve();
    await rig.turn();

    // Deliver initial samples for both peers (watch id 1).
    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 100,
      paused: false,
      peers: {
        Engine: { sample_ms: 100, values: { u: 11 } },
        Brake: { sample_ms: 100, values: { u: 40 } },
      },
    });
    expect(engVar.get().value).toBe(11);
    expect(engVar.get().condition.kind).toBe('live');
    expect(brkVar.get().value).toBe(40);
    expect(brkVar.get().condition.kind).toBe('live');

    // Brake disconnects (same generation or empty incarnation while stopped) -> stale-peer keeps last value 40.
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: false },
      ]),
    );
    expect(brkVar.get().value).toBe(40);
    expect(brkVar.get().condition.kind).toBe('stale');

    // Same-generation reconnect (incarnation stays 'brk-1', new connection_id 3) -> cached reading stays intact.
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 3 },
      ]),
    );
    expect(brkVar.get().value).toBe(40);
    expect(brkVar.get().condition.kind).toBe('live');

    // Brake restarts as a new launch generation ('brk-2') -> Brake reading clears to waiting; Engine stays live 11!
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
      ]),
    );
    expect(brkVar.get().value).toBeNull();
    expect(brkVar.get().condition.kind).toBe('waiting');
    expect(engVar.get().value).toBe(11);
    expect(engVar.get().condition.kind).toBe('live');

    // First sample from 'brk-2' transitions Brake back to live with the new sample timestamp.
    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 210,
      paused: false,
      peers: {
        Brake: { sample_ms: 210, values: { u: 50 } },
      },
    });
    expect(brkVar.get().value).toBe(50);
    expect(brkVar.get().sample_ms).toBe(210);
    expect(brkVar.get().condition.kind).toBe('live');

    offEng();
    offBrk();
  });
});

describe('PeerOpTracker single-slot anti-spam state machine', () => {
  it('suppresses rapid duplicate starts and early-HTTP-reply retries until WS confirms or link reconnects', async () => {
    const rig = await h.running();
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));
    const tracker = createPeerOpTracker(rig.front);
    const target = rig.front.status.get().target!;

    // Rapid double Start -> only 1 HTTP POST.
    const first = tracker.start('Brake', target, { keepInputs: 'all' });
    const second = tracker.start('Brake', target, { keepInputs: 'all' });
    expect(await second).toBeNull();
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(tracker.isBusy('Brake')).toBe(true);

    const req = rig.http.expectOne('api/runs/1/peers/start');
    req.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 5,
      incarnation: 'inc-2',
    });
    await first;

    // Early HTTP 200 before WS peer update -> stays in confirming-start so second Start is blocked.
    expect(tracker.get('Brake').phase).toBe('confirming-start');
    expect(await tracker.start('Brake', target)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    // WS confirms Brake is connected -> releases immediately to idle.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 5 }]),
    );
    expect(tracker.get('Brake').phase).toBe('idle');
    expect(tracker.isBusy('Brake')).toBe(false);

    // Stop with early HTTP 200 enters confirming-stop until WS sees disconnect or reconnect.
    const stopP = tracker.stop('Brake', target, { incarnation: 'inc-2', connection_id: 5 });
    expect(tracker.get('Brake').phase).toBe('stopping');
    rig.http.expectOne('api/runs/1/peers/stop').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 5,
      incarnation: 'inc-2',
      forced: false,
    });
    await stopP;
    expect(tracker.get('Brake').phase).toBe('confirming-stop');

    // Disconnect + reconnect releases confirming-stop immediately without sticking.
    rig.socket.close();
    await vi.advanceTimersByTimeAsync(ANSWER_MS);
    expect(tracker.get('Brake').phase).toBe('idle');
    tracker.close();
  });

  it('clears confirming state on run switch and reports refusal/unknown without auto-retry', async () => {
    const rig = await h.running(
      stateEvent(1, {}, { write: refusal('scenario-running', 'scenario is running') }),
    );
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));
    const tracker = createPeerOpTracker(rig.front);
    const target = rig.front.status.get().target!;

    const failed = tracker.start('Brake', target);
    rig.http.expectOne('api/runs/1/peers/start').flush(
      {
        error: {
          code: 'scenario-running',
          message: 'scenario running',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(failed).rejects.toBeInstanceOf(ActionError);
    expect(tracker.get('Brake')).toEqual({
      phase: 'idle',
      busy: false,
      problem: { code: 'scenario-running', message: 'scenario running', outcome: 'refused' },
    });
    expect(rig.http.requests).toHaveLength(0);

    // Run switch clears problem and slot cleanly.
    await rig.deliver({
      type: 'session',
      session: summary({ launcher_state: stateEvent(2) }, '2'),
    });
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
    tracker.close();
  });

  it('2-screen late Start 200 after B stopped inc-2/5 releases immediately instead of locking permanently, and next legitimate Start succeeds', async () => {
    const rig = await h.running();
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));
    const tracker = createPeerOpTracker(rig.front);
    const target = rig.front.status.get().target!;

    // Tab A clicks Start -> in-flight HTTP.
    const startA = tracker.start('Brake', target);
    const reqA = rig.http.expectOne('api/runs/1/peers/start');
    expect(tracker.get('Brake').phase).toBe('starting');

    // While A's HTTP 200 is delayed: server starts inc-2/5 (WS connected), then Tab B stops it (WS disconnected).
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 5 }]),
    );
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));

    // Now Tab A's delayed HTTP 200 arrives for inc-2/5 -> must recognize inc-2/5 was already observed and unlock.
    reqA.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 5,
      incarnation: 'inc-2',
    });
    await startA;
    expect(tracker.get('Brake').phase).toBe('idle');
    expect(tracker.isBusy('Brake')).toBe(false);

    // Next legitimate Start on Brake succeeds cleanly.
    const startNext = tracker.start('Brake', target);
    const reqNext = rig.http.expectOne('api/runs/1/peers/start');
    reqNext.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 6,
      incarnation: 'inc-3',
    });
    await startNext;
    expect(tracker.get('Brake').phase).toBe('confirming-start');
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-3', connection_id: 6 }]),
    );
    expect(tracker.get('Brake').phase).toBe('idle');
    tracker.close();
  });

  it('2-screen delayed Start A ignores B older inc-1/3 WS connect/disconnect (no premature unlock or duplicate Start) until inc-2/5 is observed', async () => {
    const rig = await h.running();
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));
    const tracker = createPeerOpTracker(rig.front);
    const target = rig.front.status.get().target!;

    // Tab A sends Start (delayed before server assigns inc-2/5).
    const startA = tracker.start('Brake', target);
    const reqA = rig.http.expectOne('api/runs/1/peers/start');

    // Meanwhile Tab B starts and stops an earlier generation inc-1/3.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 3 }]),
    );
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));

    // Tab A's Start succeeds with inc-2/5 and HTTP 200 arrives BEFORE WS delivers inc-2/5.
    reqA.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 5,
      incarnation: 'inc-2',
    });
    await startA;

    // Must remain confirming-start (inc-1/3 must NOT release inc-2/5) and block duplicate Start.
    expect(tracker.get('Brake').phase).toBe('confirming-start');
    expect(await tracker.start('Brake', target)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    // A stale WS batch with inc-1/3 connected -> disconnected also must NOT unlock confirming-start.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 3 }]),
      makePeersVars([{ name: 'Brake', connected: false }]),
    );
    expect(tracker.get('Brake').phase).toBe('confirming-start');
    expect(await tracker.start('Brake', target)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    // Once WS observes inc-2/5 (even coalesced with an immediate disconnect in the same batch), unlock cleanly.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 5 }]),
      makePeersVars([{ name: 'Brake', connected: false }]),
    );
    expect(tracker.get('Brake').phase).toBe('idle');
    expect(tracker.isBusy('Brake')).toBe(false);

    // Next legitimate Start works immediately.
    const nextStart = tracker.start('Brake', target);
    rig.http.expectOne('api/runs/1/peers/start').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 6,
      incarnation: 'inc-3',
    });
    await nextStart;
    tracker.close();
  });

  it('handles same-batch start+stop during in-flight Start, superseding newer generation, reconnect during in-flight, and symmetric Stop races', async () => {
    const rig = await h.running();
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));
    const tracker = createPeerOpTracker(rig.front);
    const target = rig.front.status.get().target!;

    // 1. Same WS batch delivers [inc-2/5 connected, disconnected] while A's Start is in flight.
    const s1 = tracker.start('Brake', target);
    const req1 = rig.http.expectOne('api/runs/1/peers/start');
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 5 }]),
      makePeersVars([{ name: 'Brake', connected: false }]),
    );
    req1.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 5,
      incarnation: 'inc-2',
    });
    await s1;
    expect(tracker.get('Brake').phase).toBe('idle');

    // 2. Strictly newer generation inc-4/9 observed while confirming inc-3/7 unlocks confirming-start.
    const s2 = tracker.start('Brake', target);
    rig.http.expectOne('api/runs/1/peers/start').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 7,
      incarnation: 'inc-3',
    });
    await s2;
    expect(tracker.get('Brake').phase).toBe('confirming-start');
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-4', connection_id: 9 }]),
    );
    expect(tracker.get('Brake').phase).toBe('idle');

    // 3. Symmetric Stop: HTTP 200 early -> confirming-stop stays locked on stale inc-4/9, unlocks when replaced by inc-5/11.
    const stop1 = tracker.stop('Brake', target, { incarnation: 'inc-4', connection_id: 9 });
    expect(
      await tracker.stop('Brake', target, { incarnation: 'inc-4', connection_id: 9 }),
    ).toBeNull();
    rig.http.expectOne('api/runs/1/peers/stop').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 9,
      incarnation: 'inc-4',
      forced: false,
    });
    await stop1;
    expect(tracker.get('Brake').phase).toBe('confirming-stop');

    // Stale WS still showing inc-4/9 keeps confirming-stop busy.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-4', connection_id: 9 }]),
    );
    expect(tracker.get('Brake').phase).toBe('confirming-stop');

    // Tab B already restarted inc-5/11 -> confirms inc-4/9 is gone -> idle, and next Stop on inc-5/11 works.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-5', connection_id: 11 }]),
    );
    expect(tracker.get('Brake').phase).toBe('idle');

    // 4. Symmetric Stop late HTTP 200 after same-batch [disconnected, inc-6/12 connected] releases immediately.
    const stop2 = tracker.stop('Brake', target, { incarnation: 'inc-5', connection_id: 11 });
    const stopReq2 = rig.http.expectOne('api/runs/1/peers/stop');
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: false }]),
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-6', connection_id: 12 }]),
    );
    stopReq2.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 11,
      incarnation: 'inc-5',
      forced: false,
    });
    await stop2;
    expect(tracker.get('Brake').phase).toBe('idle');

    // 5. Reconnect during in-flight Start releases to idle when HTTP 200 settles (never sticks on stale linkEpoch).
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));
    const s3 = tracker.start('Brake', target);
    const req3 = rig.http.expectOne('api/runs/1/peers/start');
    rig.socket.close();
    await vi.advanceTimersByTimeAsync(ANSWER_MS);
    req3.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 13,
      incarnation: 'inc-7',
    });
    await s3;
    expect(tracker.get('Brake').phase).toBe('idle');
    tracker.close();
  });

  it('tracks single max (connection_id, incarnation) without cap at 64/65+ transitions, rejects same-cid mismatched incarnation, and unlocks after row disappearance', async () => {
    const rig = await h.running();
    await rig.deliver(makePeersVars([]));
    const tracker = createPeerOpTracker(rig.front);
    const target = rig.front.status.get().target!;

    // 1. Exact 65-item counterexample: initial [], A Start held, i=1..65 Brake (step0_eligible=false,
    //    connection_id=100+i, incarnation=i===65?'new':'old') connect -> disconnect sequentially, [],
    //    HTTP 200 new/165 arrives late, +60s elapsed -> unlocked and next Start dispatches (1 request).
    const start65 = tracker.start('Brake', target);
    const req65 = rig.http.expectOne('api/runs/1/peers/start');
    for (let i = 1; i <= 65; i += 1) {
      await rig.deliver(
        makePeersVars([
          {
            name: 'Brake',
            connected: true,
            step0_eligible: false,
            connection_id: 100 + i,
            incarnation: i === 65 ? 'new' : 'old',
          },
        ]),
      );
      await rig.deliver(
        makePeersVars([{ name: 'Brake', connected: false, step0_eligible: false }]),
      );
    }
    await rig.deliver(makePeersVars([]));

    req65.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 165,
      incarnation: 'new',
    });
    await start65;
    expect(tracker.get('Brake').phase).toBe('idle');

    await vi.advanceTimersByTimeAsync(60_000);
    const followUp65 = tracker.start('Brake', target);
    const followReq65 = rig.http.expectOne('api/runs/1/peers/start');
    expect(tracker.get('Brake').phase).toBe('starting');

    // 2. Exact 64-boundary: 64 transitions ending at new64/264 + row disappearance -> unlocks cleanly.
    for (let i = 1; i <= 64; i += 1) {
      await rig.deliver(
        makePeersVars([
          {
            name: 'Brake',
            connected: true,
            step0_eligible: false,
            connection_id: 200 + i,
            incarnation: i === 64 ? 'new64' : 'old64',
          },
        ]),
      );
      await rig.deliver(
        makePeersVars([{ name: 'Brake', connected: false, step0_eligible: false }]),
      );
    }
    await rig.deliver(makePeersVars([]));
    followReq65.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 264,
      incarnation: 'new64',
    });
    await followUp65;
    expect(tracker.get('Brake').phase).toBe('idle');

    // 3. Old-only (70 transitions with cid 301..370, all 'old') must NOT unlock expected new/371
    //    AND equal connection_id with mismatched incarnation (old/370 vs new/370) must NOT unlock.
    const startOldOnly = tracker.start('Brake', target);
    const reqOldOnly = rig.http.expectOne('api/runs/1/peers/start');
    for (let i = 1; i <= 70; i += 1) {
      await rig.deliver(
        makePeersVars([
          {
            name: 'Brake',
            connected: true,
            step0_eligible: false,
            connection_id: 300 + i,
            incarnation: 'old',
          },
        ]),
      );
      await rig.deliver(makePeersVars([]));
    }
    reqOldOnly.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 370,
      incarnation: 'new-mismatch',
    });
    await startOldOnly;
    expect(tracker.get('Brake').phase).toBe('confirming-start');
    expect(await tracker.start('Brake', target)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    // Equal connection_id with wrong incarnation in confirming-start still stays locked;
    // strictly greater successor (371) unlocks cleanly.
    await rig.deliver(
      makePeersVars([
        {
          name: 'Brake',
          connected: true,
          step0_eligible: false,
          connection_id: 370,
          incarnation: 'old',
        },
      ]),
    );
    expect(tracker.get('Brake').phase).toBe('confirming-start');

    await rig.deliver(
      makePeersVars([
        {
          name: 'Brake',
          connected: true,
          step0_eligible: false,
          connection_id: 371,
          incarnation: 'successor',
        },
      ]),
    );
    expect(tracker.get('Brake').phase).toBe('idle');
    tracker.close();
  });

  it('observes started peer target in Control Watch connecting frame on online WS and unlocks late 200 while keeping old-ID anti-spam, Stop control, and same-socket resync recovery', async () => {
    const failedWatchInitial = {
      state: 'failed',
      code: 'connection-changed',
      peer: null,
      reason: 'watch closed',
    };
    const makeControlWatchVars = (
      state: 'connecting' | 'ready',
      peers: {
        name: string;
        connected: boolean;
        step0_eligible?: boolean;
        incarnation?: string;
        connection_id?: number;
      }[],
      runId = '1',
    ) => ({
      type: 'variables',
      run_id: runId,
      variables: {
        state,
        reason: state === 'connecting' ? 'watch closed: connecting again' : null,
        initial: failedWatchInitial,
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
        peers: peers.map((p) => ({
          name: p.name,
          connected: p.connected,
          step0_eligible: p.step0_eligible ?? false,
          ...(p.incarnation !== undefined ? { incarnation: p.incarnation } : {}),
          ...(p.connection_id !== undefined ? { connection_id: p.connection_id } : {}),
          variables: [],
        })),
      },
    });

    // 1. Control Watch closes right after seeing new/165 while WS stays online on same Run & Hub:
    //    h.running() initial [] -> Start held -> connecting [Brake connected:false step0_eligible:false new/165]
    //    -> ready [] -> late HTTP 200 new/165 -> +60s -> next Start dispatches 1 POST.
    const rig = await h.running();
    const tracker = createPeerOpTracker(rig.front);
    const target = rig.front.status.get().target!;

    const start1 = tracker.start('Brake', target);
    const req1 = rig.http.expectOne('api/runs/1/peers/start');
    await rig.deliver(
      makeControlWatchVars('connecting', [
        {
          name: 'Brake',
          connected: false,
          step0_eligible: false,
          incarnation: 'new',
          connection_id: 165,
        },
      ]),
    );
    expect(rig.front.status.get().link).toBe('online');
    await rig.deliver(makeControlWatchVars('ready', []));

    req1.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 165,
      incarnation: 'new',
    });
    await start1;
    expect(tracker.get('Brake').phase).toBe('idle');
    expect(tracker.isBusy('Brake')).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    const nextStart = tracker.start('Brake', target);
    const nextReq = rig.http.expectOne('api/runs/1/peers/start');
    nextReq.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 166,
      incarnation: 'inc-166',
    });
    await nextStart;
    await rig.deliver(
      makeControlWatchVars('ready', [
        {
          name: 'Brake',
          connected: true,
          step0_eligible: false,
          incarnation: 'inc-166',
          connection_id: 166,
        },
      ]),
    );
    expect(tracker.get('Brake').phase).toBe('idle');

    // 2. Stop control across Control Watch blip: synthetic connected:false on `connecting` must NOT
    //    falsely confirm stop when `ready` restores inc-166/166 still connected.
    const stop1 = tracker.stop('Brake', target, { incarnation: 'inc-166', connection_id: 166 });
    const stopReq1 = rig.http.expectOne('api/runs/1/peers/stop');
    await rig.deliver(
      makeControlWatchVars('connecting', [
        {
          name: 'Brake',
          connected: false,
          step0_eligible: false,
          incarnation: 'inc-166',
          connection_id: 166,
        },
      ]),
    );
    await rig.deliver(
      makeControlWatchVars('ready', [
        {
          name: 'Brake',
          connected: true,
          step0_eligible: false,
          incarnation: 'inc-166',
          connection_id: 166,
        },
      ]),
    );
    stopReq1.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 166,
      incarnation: 'inc-166',
      forced: false,
    });
    await stop1;
    expect(tracker.get('Brake').phase).toBe('confirming-stop');
    expect(
      await tracker.stop('Brake', target, { incarnation: 'inc-166', connection_id: 166 }),
    ).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    await rig.deliver(makeControlWatchVars('ready', []));
    expect(tracker.get('Brake').phase).toBe('idle');

    // 3. Negative control: older ID (old/169 or mismatched old/170) in Control Watch `connecting` frame
    //    followed by `ready []` must NOT unlock early HTTP 200 for new/170 (0 duplicate POSTs).
    const startOld = tracker.start('Brake', target);
    const reqOld = rig.http.expectOne('api/runs/1/peers/start');
    await rig.deliver(
      makeControlWatchVars('connecting', [
        {
          name: 'Brake',
          connected: false,
          step0_eligible: false,
          incarnation: 'old',
          connection_id: 169,
        },
      ]),
      makeControlWatchVars('connecting', [
        {
          name: 'Brake',
          connected: false,
          step0_eligible: false,
          incarnation: 'old-mismatch',
          connection_id: 170,
        },
      ]),
      makeControlWatchVars('ready', []),
    );
    // Stray variables frame for another run_id must also be ignored.
    await rig.deliver(
      makeControlWatchVars(
        'connecting',
        [
          {
            name: 'Brake',
            connected: false,
            step0_eligible: false,
            incarnation: 'new',
            connection_id: 170,
          },
        ],
        '999',
      ),
      makeControlWatchVars('ready', [], '1'),
    );
    reqOld.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 170,
      incarnation: 'new',
    });
    await startOld;
    expect(tracker.get('Brake').phase).toBe('confirming-start');
    expect(await tracker.start('Brake', target)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    await rig.deliver(
      makeControlWatchVars('ready', [
        {
          name: 'Brake',
          connected: true,
          step0_eligible: false,
          incarnation: 'new',
          connection_id: 170,
        },
      ]),
      makeControlWatchVars('ready', []),
    );
    expect(tracker.get('Brake').phase).toBe('idle');

    // 4. Adjacent path: same-socket WS `resync` (`slow-client`) + `hello`/`synced` (`peers: []`) during
    //    in-flight Start unlocks cleanly on late HTTP 200 even without a socket epoch increment.
    const startResync = tracker.start('Brake', target);
    const reqResync = rig.http.expectOne('api/runs/1/peers/start');
    await rig.deliver(
      { type: 'resync', message: 'slow-client' },
      {
        type: 'hello',
        vehicle_sil_gui: 7,
        version: '0.1.0',
        instance: 'x',
        session: summary({
          launcher_state: stateEvent(2),
          variables: makeControlWatchVars('ready', []).variables,
        }),
      },
      { type: 'synced', run_id: '1', last_seq: 50 },
    );
    reqResync.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 171,
      incarnation: 'post-resync',
    });
    await startResync;
    expect(tracker.get('Brake').phase).toBe('idle');

    const afterResync = tracker.start('Brake', target);
    rig.http.expectOne('api/runs/1/peers/start').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 172,
      incarnation: 'next-ok',
    });
    await afterResync;
    tracker.close();
  });

  it('parses explicit initial inputs strictly', () => {
    expect(parseExplicitInitialInputs('')).toEqual({ ok: true, inputs: {} });
    expect(parseExplicitInitialInputs('voltage=22, enabled=true, mode=Sport, ratio=-0.5')).toEqual({
      ok: true,
      inputs: { voltage: 22, enabled: true, mode: 'Sport', ratio: -0.5 },
    });
    expect(parseExplicitInitialInputs('broken')).toMatchObject({ ok: false });
    expect(parseExplicitInitialInputs('__proto__=1')).toMatchObject({ ok: false });
  });
});
