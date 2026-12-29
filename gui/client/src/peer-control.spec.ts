// Unit tests for peer-control protocol, RunHandle/FrontRun startPeer/stopPeer,
// generation-change stale sample invalidation, and single-slot PeerOpTracker state machine.
import { clientVariableBinder } from './client';
import { BATCH_MS } from './connection';
import { connectWithTransport } from './front';
import { tryGetLowClient } from './front-low';
import {
  ActionError,
  type Front,
  type FrontStatus,
  type Intent,
  type PeerStartOptions,
  type PeerStartResponse,
  type PeerStopResponse,
} from './index';
import {
  type PeerStartRequest,
  type RunRequest,
  buildPeerStartPath,
  buildPeerStopPath,
  readPeerStartResponse,
  readPeerStopResponse,
} from './protocol';
import {
  type PeerOpState,
  createPeerOpTracker,
  parseExplicitInitialInputs,
} from './peer-control-state';
import { runOutcome } from './session-state';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  ANSWER_MS,
  alreadyRunning,
  helloMsg,
  notRunning,
  ok,
  refusal,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';
import { Writable } from './values';
import { WriteError } from './variables';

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

  it('refuses startPeer/stopPeer on FrontRun and RunHandle when non-online (rejected, incompatible, offline, connecting) including right before physical send, then succeeds once online', async () => {
    // 1. Initial connecting before hello -> FrontRun refuses with 0 POST.
    const rigInit = await h.open();
    expect(rigInit.front.status.get().link).toBe('connecting');
    await expect(rigInit.front.run.startPeer('Brake')).rejects.toMatchObject({
      code: 'offline',
      outcome: 'refused',
    });
    await expect(
      rigInit.front.run.stopPeer('Brake', {
        peerTarget: { incarnation: 'inc-0', connection_id: 1 },
      }),
    ).rejects.toMatchObject({
      code: 'offline',
      outcome: 'refused',
    });
    expect(rigInit.http.requests).toHaveLength(0);

    // 2. Active run -> resync (connecting) refuses both RunHandle and FrontRun, then recovers on online.
    const rigConn = await h.running();
    await rigConn.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 2 }]),
    );
    const runConn = rigConn.front.run.current()!;
    const targetConn = rigConn.front.status.get().target!;
    await rigConn.deliver({ type: 'resync', message: 'slow-client' });
    expect(rigConn.front.status.get().link).toBe('connecting');

    await expect(runConn.startPeer('Brake')).rejects.toMatchObject({
      code: 'offline',
      outcome: 'refused',
    });
    await expect(runConn.stopPeer('Brake')).rejects.toMatchObject({
      code: 'offline',
      outcome: 'refused',
    });
    await expect(rigConn.front.run.startPeer('Brake')).rejects.toMatchObject({
      code: 'offline',
      outcome: 'refused',
    });
    await expect(
      rigConn.front.run.startPeer('Brake', { target: targetConn }),
    ).rejects.toMatchObject({
      code: 'offline',
      outcome: 'refused',
    });
    await expect(
      rigConn.front.run.stopPeer('Brake', {
        target: targetConn,
        peerTarget: { incarnation: 'inc-1', connection_id: 2 },
      }),
    ).rejects.toMatchObject({
      code: 'offline',
      outcome: 'refused',
    });
    expect(rigConn.http.requests).toHaveLength(0);

    // Return to online on the same run -> next legitimate startPeer & stopPeer succeed (1 POST each).
    await rigConn.deliver(
      helloMsg({
        allowed: serverAllowed(3, alreadyRunning),
        session: summary({ launcher_state: stateEvent(2) }),
      }),
      { type: 'synced', run_id: '1', last_seq: 50 },
    );
    expect(rigConn.front.status.get().link).toBe('online');

    const okStart = rigConn.front.run.startPeer('Brake');
    rigConn.http.expectOne('api/runs/1/peers/start').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 3,
      incarnation: 'inc-2',
    });
    await expect(okStart).resolves.toMatchObject({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 3,
      incarnation: 'inc-2',
    });

    const okStop = runConn.stopPeer('Brake', {
      peerTarget: { incarnation: 'inc-2', connection_id: 3 },
    });
    rigConn.http.expectOne('api/runs/1/peers/stop').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 3,
      incarnation: 'inc-2',
      forced: false,
    });
    await expect(okStop).resolves.toMatchObject({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 3,
      incarnation: 'inc-2',
      forced: false,
    });
    expect(rigConn.http.requests).toHaveLength(0);

    // 3. Synchronous WS drop right before physical dispatch (inside signal.addEventListener) and steady offline.
    for (const op of ['start', 'stop'] as const) {
      const rigOff = await h.running();
      await rigOff.deliver(
        makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 2 }]),
      );
      const runOff = rigOff.front.run.current()!;
      const dropOnListenSignal = {
        aborted: false,
        addEventListener: () => {
          rigOff.socket.fail();
        },
        removeEventListener: () => undefined,
      };
      await expect(
        op === 'start'
          ? runOff.startPeer('Brake', { signal: dropOnListenSignal })
          : runOff.stopPeer('Brake', { signal: dropOnListenSignal }),
      ).rejects.toMatchObject({ code: 'offline', outcome: 'refused' });
      expect(rigOff.front.status.get().link).toBe('offline');
      await expect(rigOff.front.run.startPeer('Brake')).rejects.toMatchObject({
        code: 'offline',
        outcome: 'refused',
      });
      await expect(rigOff.front.run.stopPeer('Brake')).rejects.toMatchObject({
        code: 'offline',
        outcome: 'refused',
      });
      expect(rigOff.http.requests).toHaveLength(0);
    }

    // 4. Auth rejected -> refuses both RunHandle and FrontRun with 0 POST.
    const rigRej = await h.running();
    await rigRej.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 2 }]),
    );
    const runRej = rigRej.front.run.current()!;
    await rigRej.deliver({
      type: 'error',
      run_id: null,
      code: 'unauthorized',
      message: 'bad token',
      detail: null,
    });
    expect(rigRej.front.status.get().link).toBe('rejected');
    await expect(runRej.startPeer('Brake')).rejects.toMatchObject({
      code: 'rejected',
      outcome: 'refused',
    });
    await expect(runRej.stopPeer('Brake')).rejects.toMatchObject({
      code: 'rejected',
      outcome: 'refused',
    });
    await expect(rigRej.front.run.startPeer('Brake')).rejects.toMatchObject({
      code: 'rejected',
      outcome: 'refused',
    });
    await expect(rigRej.front.run.stopPeer('Brake')).rejects.toMatchObject({
      code: 'rejected',
      outcome: 'refused',
    });
    expect(rigRej.http.requests).toHaveLength(0);

    // 5. Protocol incompatible -> refuses both RunHandle and FrontRun with 0 POST.
    const rigInc = await h.running();
    await rigInc.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 2 }]),
    );
    const runInc = rigInc.front.run.current()!;
    await rigInc.deliver({
      type: 'hello',
      vehicle_sil_gui: 99,
      version: '9.0.0',
      instance: 'x',
      session: null,
      replay: null,
    });
    expect(rigInc.front.status.get().link).toBe('incompatible');
    await expect(runInc.startPeer('Brake')).rejects.toMatchObject({
      code: 'incompatible',
      outcome: 'refused',
    });
    await expect(runInc.stopPeer('Brake')).rejects.toMatchObject({
      code: 'incompatible',
      outcome: 'refused',
    });
    await expect(rigInc.front.run.startPeer('Brake')).rejects.toMatchObject({
      code: 'incompatible',
      outcome: 'refused',
    });
    await expect(rigInc.front.run.stopPeer('Brake')).rejects.toMatchObject({
      code: 'incompatible',
      outcome: 'refused',
    });
    expect(rigInc.http.requests).toHaveLength(0);
  });

  it('restricts RunRequest.initial_inputs to boolean/number and allows peer-start strings', () => {
    const initialRunReq: RunRequest = {
      file: 'sim.yaml',
      disable: [],
      peer: 'Brake',
      initial_inputs: { enabled: true, voltage: 22.5 },
    };
    const rejectedInitialString: RunRequest = {
      file: 'sim.yaml',
      disable: [],
      peer: 'Brake',
      // @ts-expect-error RunRequest.initial_inputs accepts only boolean | number, not strings
      initial_inputs: { mode: 'Sport' },
    };
    const peerStartReq: PeerStartRequest = {
      instance: 'x',
      peer: 'Brake',
      initial_inputs: { enabled: true, voltage: 22.5, mode: 'Sport' },
    };
    const peerStartOpts: PeerStartOptions = {
      initialInputs: { enabled: true, voltage: 22.5, mode: 'Sport' },
    };
    expect(initialRunReq.initial_inputs).toEqual({ enabled: true, voltage: 22.5 });
    expect(rejectedInitialString.initial_inputs).toEqual({ mode: 'Sport' });
    expect(peerStartReq.initial_inputs).toEqual({ enabled: true, voltage: 22.5, mode: 'Sport' });
    expect(peerStartOpts.initialInputs).toEqual({ enabled: true, voltage: 22.5, mode: 'Sport' });
  });

  it('keeps peer and initial_inputs off Intent while preserving low-level RunRequest and PeerStartOptions.initialInputs', async () => {
    const noIntentPeer: 'peer' extends keyof Intent ? never : true = true;
    const noIntentInitialInputs: 'initial_inputs' extends keyof Intent ? never : true = true;
    const lowRunReq: RunRequest = {
      file: 'sim.yaml',
      disable: [],
      peer: 'Brake',
      initial_inputs: { u: 1 },
    };
    const startOpts: PeerStartOptions = { initialInputs: { u: 1 } };
    expect(noIntentPeer && noIntentInitialInputs).toBe(true);
    expect(lowRunReq.peer).toBe('Brake');
    expect(startOpts.initialInputs).toEqual({ u: 1 });

    const rig = await h.open();
    await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
      type: 'synced',
      run_id: null,
      last_seq: null,
    });
    const badIntent = { peer: 'Brake', initial_inputs: { u: 1 } } as unknown as Intent;
    await expect(rig.front.run.start(badIntent, { file: 'sim.yaml' })).rejects.toMatchObject({
      code: 'unknown-field',
      outcome: 'refused',
    });
    await expect(rig.front.check(badIntent, { file: 'sim.yaml' })).rejects.toMatchObject({
      code: 'unknown-field',
      outcome: 'refused',
    });
    expect(rig.http.requests).toHaveLength(0);
  });

  it('applies peer timeout default 65000, max 120000, and 120001 refusal', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 2 }]),
    );
    const run = rig.front.run.current()!;

    const ops: {
      path: string;
      baseBody: Record<string, unknown>;
      response: Record<string, unknown>;
      call: (timeoutMs?: number) => Promise<unknown>;
    }[] = [
      {
        path: 'api/runs/1/peers/start',
        baseBody: { instance: 'x', peer: 'Brake' },
        response: {
          instance: 'x',
          run_id: '1',
          peer: 'Brake',
          connection_id: 2,
          incarnation: 'inc-1',
        },
        call: (timeoutMs) => {
          if (timeoutMs === undefined) return run.startPeer('Brake');
          return run.startPeer('Brake', { timeoutMs });
        },
      },
      {
        path: 'api/runs/1/peers/stop',
        baseBody: {
          instance: 'x',
          target: { peer: 'Brake', incarnation: 'inc-1', connection_id: 2 },
        },
        response: {
          instance: 'x',
          run_id: '1',
          peer: 'Brake',
          connection_id: 2,
          incarnation: 'inc-1',
          forced: false,
        },
        call: (timeoutMs) => {
          if (timeoutMs === undefined) return run.stopPeer('Brake');
          return run.stopPeer('Brake', { timeoutMs });
        },
      },
    ];

    for (const op of ops) {
      const omittedP = op.call();
      const omittedReq = rig.http.expectOne(op.path);
      expect(omittedReq.request.body).toEqual(op.baseBody);
      expect(Object.hasOwn(omittedReq.request.body as object, 'timeout_ms')).toBe(false);
      expect(omittedReq.request.timeoutMs).toBe(65_000);
      omittedReq.flush(op.response);
      await expect(omittedP).resolves.toEqual(op.response);

      const maxP = op.call(120_000);
      const maxReq = rig.http.expectOne(op.path);
      expect(maxReq.request.body).toEqual({ ...op.baseBody, timeout_ms: 120_000 });
      expect(maxReq.request.timeoutMs).toBe(125_000);
      maxReq.flush(op.response);
      await expect(maxP).resolves.toEqual(op.response);

      await expect(op.call(120_001)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      expect(rig.http.requests).toHaveLength(0);
    }

    rig.http.verify();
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

  it('clears pure queued display on real generation change while preserving same-generation reconnects, isolating late operation/wait-problem/hello, and keeping low-level result honest', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 },
      ]),
    );
    const brkVar = rig.front.variable('Brake.u');
    const offBrk = brkVar.subscribe(() => undefined);
    const lowBind = tryGetLowClient(rig.front)!.variables.bind({ peer: 'Brake', name: 'u' });
    await Promise.resolve();
    await rig.turn();

    // Queue write 77 on brk-1 and confirm HTTP 200 (accepted queued, operation not yet settled).
    const q1P = brkVar.enqueue(77);
    const req1 = rig.http.expectOne('api/write');
    expect(req1.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 77 } },
      targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
    });
    req1.flush({ run_id: '1', operation: 1, all_queued: true });
    const q1 = await q1P;
    const q1Applied = q1.applied().catch((e: unknown) => e);
    expect(brkVar.get()).toMatchObject({
      display_value: 77,
      writing: true,
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 1, value: 77 },
      problem: null,
    });
    expect(lowBind.state.get()).toMatchObject({
      pending: 77,
      writeStatus: { kind: 'queued', seq: 1, value: 77 },
    });

    // Temporary disconnect and same-generation reconnect (brk-1, new connection_id 3) keep queued 77.
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: false },
      ]),
    );
    expect(brkVar.get()).toMatchObject({
      display_value: 77,
      writing: true,
      write_phase: 'queued',
    });
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 3 },
      ]),
    );
    expect(brkVar.get()).toMatchObject({
      display_value: 77,
      writing: true,
      write_phase: 'queued',
    });

    // Real generation change (brk-1 -> brk-2) before operation(1) arrives clears old queued view
    // on both FrontVariable and low-level VariableBinding.
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
      ]),
    );
    expect(brkVar.get()).toMatchObject({
      value: null,
      display_value: null,
      writing: false,
      problem: null,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
    });
    expect(lowBind.state.get()).toMatchObject({
      pending: null,
      writeStatus: { kind: 'idle' },
    });

    // First sample from brk-2 (5) is shown directly, never covered by old queued 77.
    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 520,
      paused: false,
      peers: { Brake: { sample_ms: 520, values: { u: 5 } } },
    });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      problem: null,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
    });

    // Aborting a wait on superseded q1 rejects caller honestly without leaking problem into brk-2.
    const abortWait = new AbortController();
    const q1AbortedWait = q1.applied({ signal: abortWait.signal }).catch((e: unknown) => e);
    abortWait.abort();
    expect(await q1AbortedWait).toMatchObject({ code: 'aborted', outcome: 'unknown' });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      problem: null,
      write_phase: 'idle',
    });

    // Next normal write on brk-2 starts cleanly with the new target identity.
    const q2P = brkVar.enqueue(42);
    const req2 = rig.http.expectOne('api/write');
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 42 } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req2.flush({ run_id: '1', operation: 2, all_queued: true });
    const q2 = await q2P;

    // Late operation(1) for brk-1 delivers real outcome to q1 caller without corrupting brk-2's active write/problem.
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 1,
      state: 'unknown',
      done: true,
      peers: {
        Brake: {
          state: 'unknown',
          applied_at_ms: null,
          late: false,
          reason: 'peer restarted',
          applied_writes: null,
          failed_write: null,
        },
      },
    });
    expect(await q1Applied).toMatchObject({
      code: 'unknown',
      operation: { seq: 1, state: 'unknown', done: true },
    });
    expect(brkVar.get()).toMatchObject({
      display_value: 42,
      writing: true,
      problem: null,
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 2, value: 42 },
    });

    // brk-2's write settles applied cleanly.
    const q2Applied = q2.applied();
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 2,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 540,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await expect(q2Applied).resolves.toMatchObject({ seq: 2, applied_at_ms: 540 });
    expect(brkVar.get()).toMatchObject({
      writing: false,
      problem: null,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 2, at_ms: 540 },
    });

    // Bundled hello carrying both a settled old-generation operation and the new incarnation (brk-3)
    // delivers the real outcome to the caller while leaving brk-3 display clean.
    const q3P = brkVar.enqueue(66);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 3, all_queued: true });
    const q3 = await q3P;
    const q3Applied = q3.applied().catch((e: unknown) => e);
    const brk3Vars = makePeersVars([
      { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
      { name: 'Brake', connected: true, incarnation: 'brk-3', connection_id: 5 },
    ]).variables;
    await rig.deliver(
      helloMsg({
        allowed: serverAllowed(3, alreadyRunning),
        session: summary({
          launcher_state: stateEvent(2),
          variables: {
            ...brk3Vars,
            operations: [
              {
                run_id: '1',
                seq: 3,
                state: 'unknown',
                done: true,
                peers: {
                  Brake: {
                    state: 'unknown',
                    applied_at_ms: null,
                    late: false,
                    reason: 'peer restarted during reconnect',
                    applied_writes: null,
                    failed_write: null,
                  },
                },
              },
            ],
          },
        }),
      }),
      { type: 'synced', run_id: '1', last_seq: 50 },
    );
    expect(await q3Applied).toMatchObject({
      code: 'unknown',
      operation: { seq: 3, state: 'unknown', done: true },
    });
    expect(brkVar.get()).toMatchObject({
      value: null,
      display_value: null,
      writing: false,
      problem: null,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
    });

    lowBind.close();
    offBrk();
  });

  it('hides delayed HTTP display across real generation change while preserving compound exclusion and same-key order until HTTP answers', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 },
      ]),
    );
    const run = rig.front.run.current()!;
    const engVar = rig.front.variable('Engine.u');
    const brkVar = rig.front.variable('Brake.u');
    const offEng = engVar.subscribe(() => undefined);
    const offBrk = brkVar.subscribe(() => undefined);
    await Promise.resolve();
    await rig.turn();

    // Part A: single-peer delayed HTTP keeps compound stepAndRead excluded until HTTP answers.
    const singleP = brkVar.enqueue(77);
    const singleReq = rig.http.expectOne('api/write');
    expect(singleReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 77 } },
      targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
    });

    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
      ]),
    );
    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 520,
      paused: false,
      peers: { Brake: { sample_ms: 520, values: { u: 5 } } },
    });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      problem: null,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
    });

    // While old single-peer HTTP is still unanswered, compound stepAndRead MUST be refused (0 HTTP).
    await expect(run.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
      code: 'busy',
      outcome: 'refused',
    });
    expect(rig.http.requests).toHaveLength(0);

    // Late HTTP response for singleReq delivers honest outcome to caller without contaminating brk-2.
    singleReq.flush({
      run_id: '1',
      operation: 1,
      all_queued: false,
      operation_record: {
        seq: 1,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'target connection changed',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    await expect(singleP).rejects.toBeInstanceOf(ActionError);
    await expect(singleP).rejects.toMatchObject({
      code: 'invalid',
      outcome: 'refused',
      operation: {
        seq: 1,
        done: true,
        state: 'invalid',
        peers: {
          Brake: {
            state: 'invalid',
            reason: 'target connection changed',
            applied_writes: 0,
          },
        },
      },
    });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      problem: null,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
    });

    // Once old HTTP finished, next write on brk-2 dispatches with the new pin and succeeds.
    const freshAfterSingleP = brkVar.write(33);
    const freshAfterSingleReq = rig.http.expectOne('api/write');
    expect(freshAfterSingleReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 33 } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    freshAfterSingleReq.flush({ run_id: '1', operation: 2, all_queued: true });
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 2,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 530,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await expect(freshAfterSingleP).resolves.toMatchObject({ seq: 2, applied_at_ms: 530 });

    // Part B: multi-peer delayed HTTP keeps Engine sending, clears Brake display, refuses compound,
    // preserves same-key order for a follow-up on brk-3, and settles Engine normally.
    const batchP = rig.front.enqueueVariables({ 'Engine.u': 10, 'Brake.u': 77 });
    const batchReq = rig.http.expectOne('api/write');
    expect(batchReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { u: 10 }, Brake: { u: 77 } },
      targets: {
        Engine: { incarnation: 'eng-1', connection_id: 1 },
        Brake: { incarnation: 'brk-2', connection_id: 4 },
      },
    });

    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-3', connection_id: 5 },
      ]),
    );
    expect(engVar.get()).toMatchObject({
      display_value: 10,
      writing: true,
      write_phase: 'sending',
    });
    expect(brkVar.get()).toMatchObject({
      value: null,
      display_value: null,
      writing: false,
      problem: null,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
    });

    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 540,
      paused: false,
      peers: { Brake: { sample_ms: 540, values: { u: 5 } } },
    });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      problem: null,
      write_phase: 'idle',
    });

    await expect(run.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
      code: 'busy',
      outcome: 'refused',
    });

    // Follow-up write on brk-3 waits behind unanswered batchReq (same-key FIFO, 0 overlapping POST).
    const nextP = brkVar.write(44);
    expect(rig.http.requests).toHaveLength(0);
    expect(brkVar.get()).toMatchObject({ display_value: 5, writing: true });

    // batchReq answers -> nextP dispatches with (brk-3, 5) immediately.
    batchReq.flush({
      run_id: '1',
      operation: 3,
      all_queued: false,
      operation_record: {
        seq: 3,
        state: 'queued',
        done: false,
        peers: {
          Engine: {
            state: 'queued',
            applied_at_ms: null,
            late: false,
            reason: null,
            applied_writes: null,
            failed_write: null,
          },
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'target connection changed',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    const qBatch = await batchP;
    const batchApplied = qBatch.applied().catch((e: unknown) => e);
    const nextReq = rig.http.expectOne('api/write');
    expect(nextReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 44 } },
      targets: { Brake: { incarnation: 'brk-3', connection_id: 5 } },
    });
    nextReq.flush({ run_id: '1', operation: 4, all_queued: true });
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 4,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 550,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await expect(nextP).resolves.toMatchObject({ seq: 4, applied_at_ms: 550 });

    // Late mixed operation(3) settles Engine normally and delivers real result to caller without overwriting brk-3.
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 3,
      state: 'mixed',
      done: true,
      peers: {
        Engine: {
          state: 'applied',
          applied_at_ms: 560,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
        Brake: {
          state: 'invalid',
          applied_at_ms: null,
          late: false,
          reason: 'target connection changed',
          applied_writes: 0,
          failed_write: null,
        },
      },
    });
    expect(await batchApplied).toMatchObject({
      code: 'mixed',
      operation: {
        seq: 3,
        peers: {
          Engine: { state: 'applied', applied_writes: 1 },
          Brake: { state: 'invalid', applied_writes: 0 },
        },
      },
    });
    expect(engVar.get()).toMatchObject({
      writing: false,
      problem: null,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 3, at_ms: 560 },
    });
    expect(brkVar.get()).toMatchObject({
      writing: false,
      problem: null,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 4, at_ms: 550 },
    });

    offEng();
    offBrk();
  });

  it('hides co-located old queued/sending/pending display on new generation while preserving single pinned flush, multi-peer partial settlement, invalid diagnostics, and next normal writes', async () => {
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

    // Part A: co-located sending (77) + unsent pendingLatest (88) on brk-1 -> brk-2 sample 5 is never covered.
    brkVar.writeLatest(77);
    const req1 = rig.http.expectOne('api/write');
    brkVar.writeLatest(88);
    expect(rig.http.requests).toHaveLength(0);

    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
      ]),
    );
    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 520,
      paused: false,
      peers: { Brake: { sample_ms: 520, values: { u: 5 } } },
    });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      pending_value: null,
      writing: false,
      problem: null,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
    });

    // req1 finishes -> buffered 88 dispatches once with original brk-1 pin, never rebinds or covers 5, and surfaces invalid.
    req1.flush({ run_id: '1', operation: 1, all_queued: true });
    const req2 = rig.http.expectOne('api/write');
    expect(req2.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 88 } },
      targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
    });
    expect(brkVar.get()).toMatchObject({ display_value: 5, writing: false });
    req2.flush({
      run_id: '1',
      operation: 2,
      all_queued: false,
      operation_record: {
        seq: 2,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale target',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    await rig.turn();
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      write_phase: 'not-applied',
      write_status: { kind: 'failed', code: 'invalid', seq: 2, phase: 'not-applied' },
      problem: {
        code: 'invalid',
        message: 'the write (operation 2) was not applied: Brake: invalid (stale target)',
      },
    });
    expect(rig.http.requests).toHaveLength(0);

    // Part B: co-located accepted queued (77) + multi-peer waitQueue { Engine, Brake } on brk-2 -> brk-3.
    const oldQueuedP = brkVar.enqueue(77);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 10, all_queued: true });
    const oldQueued = await oldQueuedP;
    const oldQueuedApplied = oldQueued.applied().catch((e: unknown) => e);

    const engBlockerP = engVar.enqueue(1);
    const engBlockerReq = rig.http.expectOne('api/write');
    const multiP = rig.front.enqueueVariables({ 'Engine.u': 20, 'Brake.u': 99 });
    expect(rig.http.requests).toHaveLength(0);

    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-3', connection_id: 5 },
      ]),
    );
    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 550,
      paused: false,
      peers: { Brake: { sample_ms: 550, values: { u: 5 } } },
    });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      problem: null,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
    });

    // Late operation(10) for co-located old queued 77 delivers real result to caller without touching brk-3.
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 10,
      state: 'unknown',
      done: true,
      peers: {
        Brake: {
          state: 'unknown',
          applied_at_ms: null,
          late: false,
          reason: 'peer restarted',
          applied_writes: null,
          failed_write: null,
        },
      },
    });
    expect(await oldQueuedApplied).toMatchObject({ code: 'unknown', operation: { seq: 10 } });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      problem: null,
      write_phase: 'idle',
    });

    // Engine blocker completes -> multi-peer batch dispatches once with brk-2 pin, Engine applies, Brake surfaces invalid.
    engBlockerReq.flush({ run_id: '1', operation: 11, all_queued: true });
    await engBlockerP;
    const multiReq = rig.http.expectOne('api/write');
    expect(multiReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { u: 20 }, Brake: { u: 99 } },
      targets: {
        Engine: { incarnation: 'eng-1', connection_id: 1 },
        Brake: { incarnation: 'brk-2', connection_id: 4 },
      },
    });
    expect(brkVar.get()).toMatchObject({ display_value: 5, writing: false });
    multiReq.flush({
      run_id: '1',
      operation: 12,
      all_queued: false,
      operation_record: {
        seq: 12,
        state: 'queued',
        done: false,
        peers: {
          Engine: {
            state: 'queued',
            applied_at_ms: null,
            late: false,
            reason: null,
            applied_writes: null,
            failed_write: null,
          },
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'target connection changed',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    const multiQueued = await multiP;
    expect(brkVar.get()).toMatchObject({ display_value: 5, writing: false });
    const multiApplied = multiQueued.applied().catch((e: unknown) => e);
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 12,
      state: 'mixed',
      done: true,
      peers: {
        Engine: {
          state: 'applied',
          applied_at_ms: 560,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
        Brake: {
          state: 'invalid',
          applied_at_ms: null,
          late: false,
          reason: 'target connection changed',
          applied_writes: 0,
          failed_write: null,
        },
      },
    });
    expect(await multiApplied).toMatchObject({
      code: 'mixed',
      operation: {
        seq: 12,
        peers: {
          Engine: { state: 'applied', applied_writes: 1 },
          Brake: { state: 'invalid', applied_writes: 0 },
        },
      },
    });
    expect(engVar.get()).toMatchObject({
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 12, at_ms: 560 },
      problem: null,
    });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      write_phase: 'not-applied',
      write_status: { kind: 'failed', code: 'invalid', seq: 12, phase: 'not-applied' },
      problem: { code: 'invalid', message: 'target connection changed' },
    });

    // Next normal write on brk-3 captures (brk-3, 5) and succeeds.
    const freshP = brkVar.write(6);
    const freshReq = rig.http.expectOne('api/write');
    expect(freshReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 6 } },
      targets: { Brake: { incarnation: 'brk-3', connection_id: 5 } },
    });
    freshReq.flush({ run_id: '1', operation: 13, all_queued: true });
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 13,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 570,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await expect(freshP).resolves.toMatchObject({ seq: 13, applied_at_ms: 570 });
    expect(brkVar.get()).toMatchObject({ write_phase: 'applied', problem: null });

    offEng();
    offBrk();
  });

  it('preserves newer-generation writeLatest low-level pending and needsValue across stale multi-key wait dispatch (done:true mixed, done:false late mixed, and same-generation control)', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 },
      ]),
    );
    const run = rig.front.run.current()!;
    const low = tryGetLowClient(rig.front)!;
    const engVar = rig.front.variable('Engine.u');
    const brkVar = rig.front.variable('Brake.u');
    const offEng = engVar.subscribe(() => undefined);
    const offBrk = brkVar.subscribe(() => undefined);
    const lowBind = low.variables.bind({ peer: 'Brake', name: 'u' }, { needsValue: true });
    await Promise.resolve();
    await rig.turn();

    // Case A: done:true mixed immediate rejection on stale multi-key wait while brk-2 writeLatest(44) is buffered.
    const engBlocker1P = engVar.enqueue(1);
    const engBlocker1Req = rig.http.expectOne('api/write');
    const multiOld1P = rig.front
      .enqueueVariables({ 'Engine.u': 20, 'Brake.u': 99 })
      .catch((e: unknown) => e);
    expect(rig.http.requests).toHaveLength(0);

    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
      ]),
    );
    expect(lowBind.state.get()).toMatchObject({
      reading: undefined,
      pending: null,
      block: 'no-value',
    });

    brkVar.writeLatest(44);
    expect(brkVar.get()).toMatchObject({
      value: null,
      display_value: 44,
      pending_value: 44,
      writing: true,
      write_phase: 'idle',
      problem: null,
    });
    expect(lowBind.state.get()).toMatchObject({
      reading: undefined,
      pending: 44,
      block: null,
      writeStatus: { kind: 'idle' },
    });

    // Engine blocker completes -> multiOld1 dispatches with original brk-1 pin, preserving brk-2 pending/needsValue.
    engBlocker1Req.flush({ run_id: '1', operation: 1, all_queued: true });
    await engBlocker1P;
    const multiReq1 = rig.http.expectOne('api/write');
    expect(multiReq1.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Engine: { u: 20 }, Brake: { u: 99 } },
      targets: {
        Engine: { incarnation: 'eng-1', connection_id: 1 },
        Brake: { incarnation: 'brk-1', connection_id: 2 },
      },
    });
    expect(engVar.get()).toMatchObject({
      display_value: 20,
      writing: true,
      write_phase: 'sending',
    });
    expect(brkVar.get()).toMatchObject({
      value: null,
      display_value: 44,
      pending_value: 44,
      writing: true,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
      problem: null,
    });
    expect(lowBind.state.get()).toMatchObject({
      reading: undefined,
      pending: 44,
      block: null,
      writeStatus: { kind: 'idle' },
    });
    // Compound step exclusion stays active while multiOld1 HTTP is in flight.
    await expect(run.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
      code: 'busy',
      outcome: 'refused',
    });

    // Immediate done:true mixed response rejects multiOld1 honestly, settles Engine applied, and dispatches 44 on brk-2.
    multiReq1.flush({
      run_id: '1',
      operation: 2,
      all_queued: false,
      operation_record: {
        seq: 2,
        state: 'mixed',
        done: true,
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 510,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale target',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await multiOld1P).toMatchObject({
      code: 'mixed',
      outcome: 'unknown',
      operation: {
        seq: 2,
        state: 'mixed',
        done: true,
        peers: {
          Engine: { state: 'applied', applied_writes: 1 },
          Brake: { state: 'invalid', applied_writes: 0 },
        },
      },
    });
    expect(engVar.get()).toMatchObject({
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 2, at_ms: 510 },
      problem: null,
    });
    const req44 = rig.http.expectOne('api/write');
    expect(req44.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 44 } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    expect(brkVar.get()).toMatchObject({
      display_value: 44,
      pending_value: null,
      writing: true,
      write_phase: 'sending',
      problem: null,
    });
    expect(lowBind.state.get()).toMatchObject({
      pending: 44,
      block: null,
      writeStatus: { kind: 'sending', value: 44 },
    });
    req44.flush({ run_id: '1', operation: 3, all_queued: true });
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 3,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 520,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    expect(brkVar.get()).toMatchObject({
      writing: false,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 3, at_ms: 520, value: 44 },
      problem: null,
    });

    // Case B: done:false multi-key wait -> brk-3 writeLatest(45) applies -> late WS mixed settles Engine without touching Brake.
    const engBlocker2P = engVar.enqueue(2);
    const engBlocker2Req = rig.http.expectOne('api/write');
    const multiOld2P = rig.front.enqueueVariables({ 'Engine.u': 21, 'Brake.u': 98 });

    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-3', connection_id: 5 },
      ]),
    );
    brkVar.writeLatest(45);
    engBlocker2Req.flush({ run_id: '1', operation: 10, all_queued: true });
    await engBlocker2P;
    const multiReq2 = rig.http.expectOne('api/write');
    expect(lowBind.state.get()).toMatchObject({
      reading: undefined,
      pending: 45,
      block: null,
      writeStatus: { kind: 'idle' },
    });
    multiReq2.flush({
      run_id: '1',
      operation: 11,
      all_queued: false,
      operation_record: {
        seq: 11,
        state: 'queued',
        done: false,
        peers: {
          Engine: {
            state: 'queued',
            applied_at_ms: null,
            late: false,
            reason: null,
            applied_writes: null,
            failed_write: null,
          },
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale target',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    const multiQueued2 = await multiOld2P;
    const multiApplied2 = multiQueued2.applied().catch((e: unknown) => e);

    const req45 = rig.http.expectOne('api/write');
    expect(req45.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 45 } },
      targets: { Brake: { incarnation: 'brk-3', connection_id: 5 } },
    });
    req45.flush({ run_id: '1', operation: 12, all_queued: true });
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 12,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 540,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 11,
      state: 'mixed',
      done: true,
      peers: {
        Engine: {
          state: 'applied',
          applied_at_ms: 550,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
        Brake: {
          state: 'invalid',
          applied_at_ms: null,
          late: false,
          reason: 'stale target',
          applied_writes: 0,
          failed_write: null,
        },
      },
    });
    expect(await multiApplied2).toMatchObject({ code: 'mixed', operation: { seq: 11 } });
    expect(engVar.get()).toMatchObject({
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 11, at_ms: 550 },
      problem: null,
    });
    expect(brkVar.get()).toMatchObject({
      writing: false,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 12, at_ms: 540, value: 45 },
      problem: null,
    });

    // Case C: same-generation control keeps existing sending/pending behavior unchanged.
    const engBlocker3P = engVar.enqueue(3);
    const engBlocker3Req = rig.http.expectOne('api/write');
    const multiSameP = rig.front.enqueueVariables({ 'Engine.u': 22, 'Brake.u': 97 });
    brkVar.writeLatest(46);
    engBlocker3Req.flush({ run_id: '1', operation: 20, all_queued: true });
    await engBlocker3P;
    const multiSameReq = rig.http.expectOne('api/write');
    expect(brkVar.get()).toMatchObject({
      display_value: 46,
      pending_value: 46,
      writing: true,
      write_phase: 'sending',
      write_status: { kind: 'sending', value: 97 },
    });
    expect(lowBind.state.get()).toMatchObject({
      pending: 97,
      block: null,
      writeStatus: { kind: 'sending', value: 97 },
    });
    multiSameReq.flush({ run_id: '1', operation: 21, all_queued: true });
    await multiSameP;
    const req46 = rig.http.expectOne('api/write');
    expect(req46.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 46 } },
      targets: { Brake: { incarnation: 'brk-3', connection_id: 5 } },
    });
    req46.flush({ run_id: '1', operation: 22, all_queued: true });
    await rig.deliver(
      {
        type: 'operation',
        run_id: '1',
        seq: 21,
        state: 'applied',
        done: true,
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 560,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
          Brake: {
            state: 'applied',
            applied_at_ms: 560,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
        },
      },
      {
        type: 'operation',
        run_id: '1',
        seq: 22,
        state: 'applied',
        done: true,
        peers: {
          Brake: {
            state: 'applied',
            applied_at_ms: 570,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
        },
      },
    );
    expect(brkVar.get()).toMatchObject({
      writing: false,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 22, at_ms: 570, value: 46 },
      problem: null,
    });

    lowBind.close();
    offEng();
    offBrk();
  });

  it('protects active current-generation queued write and its late applied settlement across stale ManualInputs.step, explicit targets, and writeLatest first-sends (504 and invalid)', async () => {
    const pausedAt = (rev: number, timeEpoch: number, ms = 100) =>
      stateEvent(
        rev,
        {
          paused: true,
          paused_at_ms: ms,
          paused_at_ns: ms * 1_000_000,
          time_epoch: timeEpoch,
          holding: false,
        },
        { resume: ok, step: { ...ok, min_ms: 10, max_ms: 5000 } },
      );

    const rig = await h.running(pausedAt(1, 1));
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 },
      ]),
    );
    const run = rig.front.run.current()!;
    const low = tryGetLowClient(rig.front)!;
    const binder = clientVariableBinder(low)!;
    const brkVar = rig.front.variable('Brake.u');
    const offBrk = brkVar.subscribe(() => undefined);
    const lowBind = low.variables.bind({ peer: 'Brake', name: 'u' });
    await Promise.resolve();
    await rig.turn();

    const manual = rig.front.createManualInputs();

    // Case A: ManualInputs.stage(77) on brk-1 -> restart brk-2 -> q42 queued -> step() old 77 -> HTTP 504 -> q42 applies -> next 55 applies.
    expect(manual.stage('Brake.u', 77)).toBe('staged');
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
      ]),
    );
    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 100,
      paused: true,
      peers: { Brake: { sample_ms: 100, values: { u: 5 } } },
    });
    expect(manual.pending('Brake.u')).toBe(77);

    const q42P = brkVar.enqueue(42);
    const req42 = rig.http.expectOne('api/write');
    expect(req42.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 42 } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req42.flush({ run_id: '1', operation: 10, all_queued: true });
    const q42 = await q42P;
    const q42Applied = q42.applied({ allowPausedWait: true });

    const step504P = manual.step(10).catch((e: unknown) => e);
    const req77 = rig.http.expectOne('api/write');
    expect(req77.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 77 } },
      targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
    });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 42,
      pending_value: null,
      writing: true,
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 10, value: 42 },
      problem: null,
    });
    expect(lowBind.state.get()).toMatchObject({
      reading: { value: 5 },
      pending: 42,
      writeStatus: { kind: 'queued', seq: 10, value: 42 },
    });
    await expect(run.stepAndRead({ stepMs: 10 })).rejects.toMatchObject({
      code: 'busy',
      outcome: 'refused',
    });

    req77.flush(
      { error: { code: 'write-timeout', message: 'write timed out' } },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    expect(await step504P).toMatchObject({ code: 'write-timeout', outcome: 'unknown' });
    expect(rig.http.requests).toHaveLength(0);
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 42,
      writing: true,
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 10, value: 42 },
      problem: null,
    });
    expect(lowBind.state.get()).toMatchObject({
      reading: { value: 5 },
      pending: 42,
      writeStatus: { kind: 'queued', seq: 10, value: 42 },
    });

    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 10,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 110,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await expect(q42Applied).resolves.toMatchObject({ seq: 10, applied_at_ms: 110 });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 10, at_ms: 110, value: 42 },
      problem: null,
    });
    expect(lowBind.state.get()).toMatchObject({
      reading: { value: 5 },
      pending: null,
      writeStatus: { kind: 'applied', seq: 10, at_ms: 110, value: 42 },
    });

    const q55P = brkVar.enqueue(55);
    const req55 = rig.http.expectOne('api/write');
    expect(req55.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 55 } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req55.flush({ run_id: '1', operation: 12, all_queued: true });
    const q55 = await q55P;
    const q55Applied = q55.applied({ allowPausedWait: true });
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 12,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 120,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await expect(q55Applied).resolves.toMatchObject({ seq: 12, applied_at_ms: 120 });

    // Case B: ManualInputs.stage(77) -> restart brk-3 -> q42b queued -> step() old 77 -> invalid -> q42b applies.
    expect(manual.stage('Brake.u', 77)).toBe('staged');
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-3', connection_id: 5 },
      ]),
    );
    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 100,
      paused: true,
      peers: { Brake: { sample_ms: 100, values: { u: 5 } } },
    });

    const q42bP = brkVar.enqueue(42);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 20, all_queued: true });
    const q42b = await q42bP;
    const q42bApplied = q42b.applied({ allowPausedWait: true });

    const stepInvalidP = manual.step(10).catch((e: unknown) => e);
    const req77b = rig.http.expectOne('api/write');
    expect(req77b.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 77 } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    req77b.flush({
      run_id: '1',
      operation: 21,
      all_queued: false,
      operation_record: {
        seq: 21,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'target connection changed',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await stepInvalidP).toMatchObject({ code: 'invalid', outcome: 'refused' });
    expect(rig.http.requests).toHaveLength(0);
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 42,
      writing: true,
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 20, value: 42 },
      problem: null,
    });
    expect(lowBind.state.get()).toMatchObject({
      reading: { value: 5 },
      pending: 42,
      writeStatus: { kind: 'queued', seq: 20, value: 42 },
    });

    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 20,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 130,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await expect(q42bApplied).resolves.toMatchObject({ seq: 20, applied_at_ms: 130 });
    expect(brkVar.get()).toMatchObject({
      writing: false,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 20, at_ms: 130, value: 42 },
      problem: null,
    });

    // Case C: explicit targets (504 and invalid) and stale writeLatest peerTarget while q42c is queued on brk-3.
    const q42cP = brkVar.enqueue(42);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 30, all_queued: true });
    const q42c = await q42cP;
    const q42cApplied = q42c.applied({ allowPausedWait: true });

    const explicit504P = brkVar
      .enqueue(77, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    rig.http
      .expectOne('api/write')
      .flush(
        { error: { code: 'write-timeout', message: 'explicit 504' } },
        { status: 504, statusText: 'Gateway Timeout' },
      );
    expect(await explicit504P).toMatchObject({ code: 'write-timeout', outcome: 'unknown' });
    expect(brkVar.get()).toMatchObject({
      display_value: 42,
      writing: true,
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 30, value: 42 },
      problem: null,
    });

    const explicitInvalidP = brkVar
      .enqueue(78, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 31,
      all_queued: false,
      operation_record: {
        seq: 31,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale explicit target',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await explicitInvalidP).toMatchObject({ code: 'invalid', outcome: 'refused' });
    expect(brkVar.get()).toMatchObject({
      display_value: 42,
      writing: true,
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 30, value: 42 },
      problem: null,
    });

    binder.writeLatest({ peer: 'Brake', name: 'u' }, 79, {
      peerTarget: { incarnation: 'brk-1', connection_id: 2 },
    });
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 32,
      all_queued: false,
      operation_record: {
        seq: 32,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale latest target',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    await rig.turn();
    expect(brkVar.get()).toMatchObject({
      display_value: 42,
      writing: true,
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 30, value: 42 },
      problem: null,
    });
    expect(lowBind.state.get()).toMatchObject({
      pending: 42,
      writeStatus: { kind: 'queued', seq: 30, value: 42 },
    });

    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 30,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 140,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await expect(q42cApplied).resolves.toMatchObject({ seq: 30, applied_at_ms: 140 });
    expect(brkVar.get()).toMatchObject({
      writing: false,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 30, at_ms: 140, value: 42 },
      problem: null,
    });

    manual.close();
    lowBind.close();
    offBrk();
  });

  it('surfaces stale first-send invalid only on empty current generation, replaces consecutive stale diagnostics in order, protects same-shape current diagnostics and recordWaitProblem on both explicit and writeLatest paths, and isolates peer re-restart and re-entrant rollback', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-1', connection_id: 2 },
      ]),
    );
    const low = tryGetLowClient(rig.front)!;
    const binder = clientVariableBinder(low)!;
    const engVar = rig.front.variable('Engine.u');
    const brkVar = rig.front.variable('Brake.u');
    const offEng = engVar.subscribe(() => undefined);
    const offBrk = brkVar.subscribe(() => undefined);
    await Promise.resolve();
    await rig.turn();

    // Move Brake to brk-2 with no current-generation writes yet.
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
      ]),
    );
    await rig.deliver({
      type: 'values',
      run_id: '1',
      watch_id: 1,
      sim_ms: 500,
      paused: false,
      peers: { Brake: { sample_ms: 500, values: { u: 5 } } },
    });

    // 1. done:true mixed partial-apply on empty brk-2 rejects caller with mixed ActionError,
    //    settles Engine applied, and surfaces Brake stale invalid without adding enumerable status keys.
    const mixedEmptyP = rig.front
      .enqueueVariables(
        { 'Engine.u': 20, 'Brake.u': 99 },
        {
          targets: {
            Engine: { incarnation: 'eng-1', connection_id: 1 },
            Brake: { incarnation: 'brk-1', connection_id: 2 },
          },
        },
      )
      .catch((e: unknown) => e);
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 2,
      all_queued: false,
      operation_record: {
        seq: 2,
        state: 'mixed',
        done: true,
        peers: {
          Engine: {
            state: 'applied',
            applied_at_ms: 510,
            late: false,
            reason: null,
            applied_writes: 1,
            failed_write: null,
          },
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'target connection changed',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await mixedEmptyP).toMatchObject({
      code: 'mixed',
      outcome: 'unknown',
      operation: {
        seq: 2,
        peers: {
          Engine: { state: 'applied', applied_writes: 1 },
          Brake: { state: 'invalid', applied_writes: 0 },
        },
      },
    });
    expect(engVar.get()).toMatchObject({
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 2, at_ms: 510 },
      problem: null,
    });
    expect(brkVar.get()).toMatchObject({
      value: 5,
      display_value: 5,
      writing: false,
      write_phase: 'not-applied',
      write_status: { kind: 'failed', code: 'invalid', seq: 2, phase: 'not-applied' },
      problem: { code: 'invalid', message: 'target connection changed' },
    });
    expect(Object.keys(brkVar.get().write_status).sort()).toEqual([
      'code',
      'kind',
      'message',
      'phase',
      'seq',
      'value',
    ]);

    // 2. Consecutive stale-pin writes with no current-generation operation replace with latest seq & diagnostic
    //    across both explicit and writeLatest paths, without allowing an older stale result to rewind a newer one.
    const stale2P = brkVar
      .enqueue(80, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 3,
      all_queued: false,
      operation_record: {
        seq: 3,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale target 2',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await stale2P).toMatchObject({ code: 'invalid', outcome: 'refused' });
    expect(brkVar.get()).toMatchObject({
      write_phase: 'not-applied',
      write_status: { kind: 'failed', code: 'invalid', seq: 3, phase: 'not-applied' },
      problem: { code: 'invalid', message: 'stale target 2' },
    });

    binder.writeLatest({ peer: 'Brake', name: 'u' }, 81, {
      peerTarget: { incarnation: 'brk-1', connection_id: 2 },
    });
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 4,
      all_queued: false,
      operation_record: {
        seq: 4,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale latest 3',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    await rig.turn();
    expect(brkVar.get()).toMatchObject({
      write_phase: 'not-applied',
      write_status: { kind: 'failed', code: 'invalid', seq: 4, phase: 'not-applied' },
      problem: {
        code: 'invalid',
        message: 'the write (operation 4) was not applied: Brake: invalid (stale latest 3)',
      },
    });

    // Out-of-order consecutive stale diagnostics: seq 6 settles before older seq 5 -> seq 6 is never rewound.
    const staleOlderP = brkVar.enqueue(82, {
      targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
    });
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 5, all_queued: true });
    const staleOlderQ = await staleOlderP;
    const staleOlderApplied = staleOlderQ.applied().catch((e: unknown) => e);

    const staleNewerP = brkVar
      .enqueue(83, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 6,
      all_queued: false,
      operation_record: {
        seq: 6,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale newer 6',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await staleNewerP).toMatchObject({ code: 'invalid', outcome: 'refused' });
    expect(brkVar.get()).toMatchObject({
      write_status: { kind: 'failed', code: 'invalid', seq: 6, phase: 'not-applied' },
      problem: { code: 'invalid', message: 'stale newer 6' },
    });

    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 5,
      state: 'invalid',
      done: true,
      peers: {
        Brake: {
          state: 'invalid',
          applied_at_ms: null,
          late: false,
          reason: 'stale older 5',
          applied_writes: 0,
          failed_write: null,
        },
      },
    });
    expect(await staleOlderApplied).toMatchObject({ code: 'invalid', operation: { seq: 5 } });
    expect(brkVar.get()).toMatchObject({
      write_status: { kind: 'failed', code: 'invalid', seq: 6, phase: 'not-applied' },
      problem: { code: 'invalid', message: 'stale newer 6' },
    });

    // 3. Same-shape legitimate current-generation invalid diagnostic takes precedence over both
    //    subsequent explicit and writeLatest stale-pin invalid responses.
    const currentInvalidP = brkVar.enqueue(84).catch((e: unknown) => e);
    const currentInvalidReq = rig.http.expectOne('api/write');
    expect(currentInvalidReq.request.body).toEqual({
      run_id: '1',
      instance: 'x',
      writes: { Brake: { u: 84 } },
      targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
    });
    currentInvalidReq.flush({
      run_id: '1',
      operation: 7,
      all_queued: false,
      operation_record: {
        seq: 7,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'current-gen invalid',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await currentInvalidP).toMatchObject({ code: 'invalid', outcome: 'refused' });
    expect(brkVar.get()).toMatchObject({
      write_phase: 'not-applied',
      write_status: { kind: 'failed', code: 'invalid', seq: 7, phase: 'not-applied' },
      problem: { code: 'invalid', message: 'current-gen invalid' },
    });

    const staleAfterCurrentP = brkVar
      .enqueue(85, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 8,
      all_queued: false,
      operation_record: {
        seq: 8,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale after current',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await staleAfterCurrentP).toMatchObject({ code: 'invalid', outcome: 'refused' });
    expect(brkVar.get()).toMatchObject({
      write_phase: 'not-applied',
      write_status: { kind: 'failed', code: 'invalid', seq: 7, phase: 'not-applied' },
      problem: { code: 'invalid', message: 'current-gen invalid' },
    });

    binder.writeLatest({ peer: 'Brake', name: 'u' }, 86, {
      peerTarget: { incarnation: 'brk-1', connection_id: 2 },
    });
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 9,
      all_queued: false,
      operation_record: {
        seq: 9,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale latest after current',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    await rig.turn();
    expect(brkVar.get()).toMatchObject({
      write_phase: 'not-applied',
      write_status: { kind: 'failed', code: 'invalid', seq: 7, phase: 'not-applied' },
      problem: { code: 'invalid', message: 'current-gen invalid' },
    });

    // 4. Current-generation recordWaitProblem (aborted apply wait) is never cleared or overwritten by stale-pin invalid.
    const q10P = brkVar.enqueue(10);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 10, all_queued: true });
    const q10 = await q10P;
    const waitAc = new AbortController();
    const waitAbortedP = q10.applied({ signal: waitAc.signal }).catch((e: unknown) => e);
    waitAc.abort();
    expect(await waitAbortedP).toMatchObject({ code: 'aborted', outcome: 'unknown' });
    expect(brkVar.get()).toMatchObject({
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 10, value: 10 },
      problem: { code: 'aborted' },
    });

    const staleDuringWaitProbP = brkVar
      .enqueue(87, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 11,
      all_queued: false,
      operation_record: {
        seq: 11,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale over wait problem',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await staleDuringWaitProbP).toMatchObject({ code: 'invalid', outcome: 'refused' });
    expect(brkVar.get()).toMatchObject({
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 10, value: 10 },
      problem: { code: 'aborted' },
    });

    binder.writeLatest({ peer: 'Brake', name: 'u' }, 88, {
      peerTarget: { incarnation: 'brk-1', connection_id: 2 },
    });
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 12,
      all_queued: false,
      operation_record: {
        seq: 12,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale latest over wait problem',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    await rig.turn();
    expect(brkVar.get()).toMatchObject({
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 10, value: 10 },
      problem: { code: 'aborted' },
    });
    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 10,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 525,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    expect(brkVar.get()).toMatchObject({
      writing: false,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 10, at_ms: 525, value: 10 },
      problem: null,
    });

    // 5. Peer re-restart during in-flight stale first-send (brk-3 -> brk-4) hides its late invalid on brk-4,
    //    and re-restart after displayed stale invalid (brk-4 -> brk-5) clears the display immediately.
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-3', connection_id: 5 },
      ]),
    );
    const staleMidRestartP = brkVar
      .enqueue(88, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    const staleMidRestartReq = rig.http.expectOne('api/write');
    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-4', connection_id: 6 },
      ]),
    );
    staleMidRestartReq.flush({
      run_id: '1',
      operation: 13,
      all_queued: false,
      operation_record: {
        seq: 13,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale from brk-3 dispatch',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await staleMidRestartP).toMatchObject({ code: 'invalid', outcome: 'refused' });
    expect(brkVar.get()).toMatchObject({
      writing: false,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
      problem: null,
    });

    // Stale first-send on brk-4 surfaces invalid, then restart to brk-5 clears it cleanly.
    const staleOnBrk4P = brkVar
      .enqueue(89, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
      .catch((e: unknown) => e);
    rig.http.expectOne('api/write').flush({
      run_id: '1',
      operation: 14,
      all_queued: false,
      operation_record: {
        seq: 14,
        state: 'invalid',
        done: true,
        peers: {
          Brake: {
            state: 'invalid',
            applied_at_ms: null,
            late: false,
            reason: 'stale on brk-4',
            applied_writes: 0,
            failed_write: null,
          },
        },
      },
    });
    expect(await staleOnBrk4P).toMatchObject({ code: 'invalid', outcome: 'refused' });
    expect(brkVar.get()).toMatchObject({
      write_phase: 'not-applied',
      write_status: { kind: 'failed', code: 'invalid', seq: 14, phase: 'not-applied' },
      problem: { code: 'invalid', message: 'stale on brk-4' },
    });

    await rig.deliver(
      makePeersVars([
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
        { name: 'Brake', connected: true, incarnation: 'brk-5', connection_id: 7 },
      ]),
    );
    expect(brkVar.get()).toMatchObject({
      writing: false,
      write_phase: 'idle',
      write_status: { kind: 'idle' },
      problem: null,
    });

    // 6. Re-entrant abort rollback on multi-key { Engine (current), Brake (stale) } rolls back Engine
    //    without disturbing Brake's active current-generation queued write.
    const q15P = brkVar.enqueue(15);
    rig.http.expectOne('api/write').flush({ run_id: '1', operation: 15, all_queued: true });
    const q15 = await q15P;
    const q15Applied = q15.applied();

    const rollbackAc = new AbortController();
    let abortedOnce = false;
    const stopRollbackSpy = binder.onChange({ peer: 'Engine', name: 'u' }, () => {
      if (!abortedOnce) {
        abortedOnce = true;
        rollbackAc.abort();
      }
    });
    const rollbackP = rig.front
      .enqueueVariables(
        { 'Engine.u': 30, 'Brake.u': 90 },
        {
          signal: rollbackAc.signal,
          targets: {
            Engine: { incarnation: 'eng-1', connection_id: 1 },
            Brake: { incarnation: 'brk-1', connection_id: 2 },
          },
        },
      )
      .catch((e: unknown) => e);
    stopRollbackSpy();
    expect(await rollbackP).toMatchObject({ code: 'aborted', outcome: 'refused' });
    expect(rig.http.requests).toHaveLength(0);
    expect(engVar.get()).toMatchObject({ writing: false, write_phase: 'applied', problem: null });
    expect(brkVar.get()).toMatchObject({
      display_value: 15,
      writing: true,
      write_phase: 'queued',
      write_status: { kind: 'queued', seq: 15, value: 15 },
      problem: null,
    });

    await rig.deliver({
      type: 'operation',
      run_id: '1',
      seq: 15,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: 580,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });
    await expect(q15Applied).resolves.toMatchObject({ seq: 15, applied_at_ms: 580 });
    expect(brkVar.get()).toMatchObject({
      writing: false,
      write_phase: 'applied',
      write_status: { kind: 'applied', seq: 15, at_ms: 580, value: 15 },
      problem: null,
    });

    offEng();
    offBrk();
  });

  describe('stale-pin explicit supersede of unsent pendingLatest', () => {
    const setupPendingLatestSupersededRig = async () => {
      const rig = await h.running();
      await rig.deliver(
        makePeersVars([
          { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
          { name: 'Brake', connected: true, incarnation: 'brk-2', connection_id: 4 },
        ]),
      );
      const low = tryGetLowClient(rig.front)!;
      const binder = clientVariableBinder(low)!;
      const brkVar = rig.front.variable('Brake.u');
      const offBrk = brkVar.subscribe(() => undefined);
      const lowBind = low.variables.bind({ peer: 'Brake', name: 'u' }, { needsValue: true });
      await Promise.resolve();
      await rig.turn();
      return {
        rig,
        binder,
        brkVar,
        lowBind,
        cleanup: () => {
          rig.http.verify();
          lowBind.close();
          offBrk();
        },
      };
    };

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

    const appliedBrakeOperation = (seq: number, appliedAtMs: number) => ({
      type: 'operation',
      run_id: '1',
      seq,
      state: 'applied',
      done: true,
      peers: {
        Brake: {
          state: 'applied',
          applied_at_ms: appliedAtMs,
          late: false,
          reason: null,
          applied_writes: 1,
          failed_write: null,
        },
      },
    });

    it('restores active current-generation pending owner on stale-pin supersede, keeps discarded latest dead, and preserves FIFO order', async () => {
      const { rig, binder, brkVar, lowBind, cleanup } = await setupPendingLatestSupersededRig();

      // Current-gen 10 sending + unsent latest 20 -> stale-pin explicit enqueue(90):
      // 20 is superseded/discarded (never revived/resent), while pending restores to active current-gen 10.
      const cur10P = brkVar.enqueue(10);
      const cur10Req = rig.http.expectOne('api/write');
      expect(cur10Req.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Brake: { u: 10 } },
        targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
      });

      brkVar.writeLatest(20);
      expect(rig.http.requests).toHaveLength(0);
      expect(lowBind.state.get()).toMatchObject({ pending: 20, block: null });
      expect(brkVar.get()).toMatchObject({ display_value: 20, pending_value: 20, writing: true });

      const stale90P = brkVar
        .enqueue(90, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
        .catch((e: unknown) => e);
      expect(rig.http.requests).toHaveLength(0);
      expect(binder.pendingLatestValue({ peer: 'Brake', name: 'u' })).toBeNull();
      expect(lowBind.state.get()).toMatchObject({ pending: 10, block: null });
      expect(brkVar.get()).toMatchObject({
        display_value: 10,
        pending_value: null,
        writing: true,
        write_phase: 'sending',
        problem: null,
      });

      // FIFO: 10 becomes queued, stale 90 dispatches next (20 is never sent), and 10 stays shown until it applies.
      cur10Req.flush({ run_id: '1', operation: 1, all_queued: true });
      const q10 = await cur10P;
      const q10Applied = q10.applied();

      const stale90Req = rig.http.expectOne('api/write');
      expect(stale90Req.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Brake: { u: 90 } },
        targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
      });
      expect(lowBind.state.get()).toMatchObject({ pending: 10, block: null });
      expect(brkVar.get()).toMatchObject({
        display_value: 10,
        pending_value: null,
        writing: true,
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 1, value: 10 },
        problem: null,
      });

      stale90Req.flush(staleInvalidRecord(2, 'stale after 10'));
      expect(await stale90P).toMatchObject({ code: 'invalid', outcome: 'refused' });
      expect(rig.http.requests).toHaveLength(0);
      expect(lowBind.state.get()).toMatchObject({ pending: 10, block: null });
      expect(brkVar.get()).toMatchObject({
        display_value: 10,
        pending_value: null,
        writing: true,
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 1, value: 10 },
        problem: null,
      });

      await rig.deliver(appliedBrakeOperation(1, 510));
      await expect(q10Applied).resolves.toMatchObject({ seq: 1, applied_at_ms: 510 });
      expect(lowBind.state.get()).toMatchObject({ pending: null, block: 'no-value' });
      expect(brkVar.get()).toMatchObject({
        writing: false,
        write_phase: 'applied',
        write_status: { kind: 'applied', seq: 1, at_ms: 510, value: 10 },
        problem: null,
      });

      cleanup();
    });

    it('keeps pending null when a same-generation explicit enqueue supersedes unsent pendingLatest and aborts before send', async () => {
      const { rig, brkVar, lowBind, cleanup } = await setupPendingLatestSupersededRig();

      const cur11P = brkVar.enqueue(11);
      const cur11Req = rig.http.expectOne('api/write');
      brkVar.writeLatest(21);
      expect(lowBind.state.get().pending).toBe(21);

      const sameGenAc = new AbortController();
      const sameGenSupP = brkVar.enqueue(31, { signal: sameGenAc.signal }).catch((e: unknown) => e);
      expect(lowBind.state.get().pending).toBeNull();
      sameGenAc.abort();
      expect(await sameGenSupP).toMatchObject({ code: 'aborted', outcome: 'refused' });
      expect(lowBind.state.get().pending).toBeNull();

      cur11Req.flush({ run_id: '1', operation: 3, all_queued: true });
      await cur11P;
      await rig.deliver(appliedBrakeOperation(3, 520));

      cleanup();
    });

    it('keeps silent current-generation sendingOwner hidden on stale-pin supersede while still notifying subscribers when silent stale-pin restores a visible owner', async () => {
      const { rig, binder, brkVar, lowBind, cleanup } = await setupPendingLatestSupersededRig();

      const silentSendingP = binder.enqueueExplicit(
        { Brake: { u: 12 } },
        {
          pinnedTarget: rig.front.status.get().target,
          checkGate: () => null,
          silentView: true,
        },
      );
      const silentSendingReq = rig.http.expectOne('api/write');
      brkVar.writeLatest(22);
      expect(lowBind.state.get().pending).toBe(22);

      const staleOverSilentP = brkVar
        .enqueue(92, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
        .catch((e: unknown) => e);
      expect(lowBind.state.get().pending).toBeNull();

      silentSendingReq.flush({ run_id: '1', operation: 4, all_queued: true });
      await silentSendingP;
      const staleOverSilentReq = rig.http.expectOne('api/write');
      staleOverSilentReq.flush(staleInvalidRecord(5, 'stale after silent'));
      expect(await staleOverSilentP).toMatchObject({ code: 'invalid', outcome: 'refused' });

      const cur13P = brkVar.enqueue(13);
      const cur13Req = rig.http.expectOne('api/write');
      brkVar.writeLatest(23);
      expect(lowBind.state.get().pending).toBe(23);
      const silentStaleObserved: (number | boolean | string | null)[] = [];
      const stopSilentStaleSub = lowBind.state.subscribe((s) => {
        silentStaleObserved.push(s.pending);
      });
      const silentStaleP = binder
        .enqueueExplicit(
          { Brake: { u: 93 } },
          {
            pinnedTarget: rig.front.status.get().target,
            writeOptions: { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } },
            checkGate: () => null,
            silentView: true,
          },
        )
        .catch((e: unknown) => e);
      stopSilentStaleSub();
      expect(lowBind.state.get().pending).toBe(13);
      expect(silentStaleObserved.at(-1)).toBe(13);

      cur13Req.flush({ run_id: '1', operation: 6, all_queued: true });
      await cur13P;
      const silentStaleReq = rig.http.expectOne('api/write');
      silentStaleReq.flush(staleInvalidRecord(7, 'silent stale'));
      const silentStaleErr = await silentStaleP;
      expect(silentStaleErr).toBeInstanceOf(WriteError);
      expect(silentStaleErr).toMatchObject({
        kind: 'failed',
        code: 'invalid',
        message: 'the write (operation 7) was not applied: Brake: invalid (silent stale)',
        operation: {
          run_id: '1',
          seq: 7,
          state: 'invalid',
          done: true,
          peers: {
            Brake: {
              state: 'invalid',
              reason: 'silent stale',
              applied_writes: 0,
            },
          },
        },
      });
      expect((silentStaleErr as WriteError).phase).toBe('not-applied');
      await rig.deliver(appliedBrakeOperation(6, 530));

      cleanup();
    });

    it('clears pending on empty current generation when stale-pin supersedes unsent latest, surfaces stale invalid diagnostics in order, and allows the next normal write', async () => {
      const { rig, binder, brkVar, lowBind, cleanup } = await setupPendingLatestSupersededRig();

      // Empty current generation (no active current-gen owner): old-pin sending + unsent latest 24 ->
      // old-pin enqueue(95) clears pending to null, discards 24, surfaces stale invalid diagnostics in order,
      // and next normal current-gen write succeeds cleanly.
      await rig.deliver(
        makePeersVars([
          { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
          { name: 'Brake', connected: true, incarnation: 'brk-3', connection_id: 5 },
        ]),
      );
      const emptyStale1P = brkVar
        .enqueue(94, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
        .catch((e: unknown) => e);
      const emptyStale1Req = rig.http.expectOne('api/write');

      brkVar.writeLatest(24);
      expect(lowBind.state.get()).toMatchObject({ pending: 24, block: null });

      const emptyStale2P = brkVar
        .enqueue(95, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
        .catch((e: unknown) => e);
      expect(binder.pendingLatestValue({ peer: 'Brake', name: 'u' })).toBeNull();
      expect(lowBind.state.get()).toMatchObject({ pending: null, block: 'no-value' });

      emptyStale1Req.flush(staleInvalidRecord(8, 'empty stale 1'));
      expect(await emptyStale1P).toMatchObject({ code: 'invalid', outcome: 'refused' });
      expect(brkVar.get()).toMatchObject({
        writing: false,
        write_phase: 'not-applied',
        write_status: { kind: 'failed', code: 'invalid', seq: 8, phase: 'not-applied' },
        problem: { code: 'invalid', message: 'empty stale 1' },
      });

      const emptyStale2Req = rig.http.expectOne('api/write');
      expect(emptyStale2Req.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Brake: { u: 95 } },
        targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
      });
      emptyStale2Req.flush(staleInvalidRecord(9, 'empty stale 2'));
      expect(await emptyStale2P).toMatchObject({ code: 'invalid', outcome: 'refused' });
      expect(brkVar.get()).toMatchObject({
        writing: false,
        write_phase: 'not-applied',
        write_status: { kind: 'failed', code: 'invalid', seq: 9, phase: 'not-applied' },
        problem: { code: 'invalid', message: 'empty stale 2' },
      });

      // Next normal current-gen write on brk-3 works cleanly and clears the stale diagnostic.
      const nextNormalP = brkVar.enqueue(30);
      const nextNormalReq = rig.http.expectOne('api/write');
      expect(nextNormalReq.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Brake: { u: 30 } },
        targets: { Brake: { incarnation: 'brk-3', connection_id: 5 } },
      });
      nextNormalReq.flush({ run_id: '1', operation: 10, all_queued: true });
      const q30 = await nextNormalP;
      const q30Applied = q30.applied();
      await rig.deliver(appliedBrakeOperation(10, 540));
      await expect(q30Applied).resolves.toMatchObject({ seq: 10, applied_at_ms: 540 });
      expect(brkVar.get()).toMatchObject({
        writing: false,
        write_phase: 'applied',
        write_status: { kind: 'applied', seq: 10, at_ms: 540, value: 30 },
        problem: null,
      });

      cleanup();
    });

    it('publishes queued seq for current-generation writeLatest while a waiting stale-pin enqueue dispatches and fails', async () => {
      const { rig, brkVar, lowBind, cleanup } = await setupPendingLatestSupersededRig();
      const seen: { phase: string; status: unknown }[] = [];
      const offSeen = brkVar.subscribe((v) => {
        seen.push({ phase: v.write_phase, status: v.write_status });
      });

      brkVar.writeLatest(10);
      const cur10Req = rig.http.expectOne('api/write');
      expect(cur10Req.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Brake: { u: 10 } },
        targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
      });

      const stale90P = brkVar
        .enqueue(90, { targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } } })
        .catch((e: unknown) => e);
      expect(rig.http.requests).toHaveLength(0);

      cur10Req.flush({ run_id: '1', operation: 1, all_queued: true });
      const stale90Req = rig.http.expectOne('api/write');
      expect(stale90Req.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Brake: { u: 90 } },
        targets: { Brake: { incarnation: 'brk-1', connection_id: 2 } },
      });
      expect(brkVar.get()).toMatchObject({
        writing: true,
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 1, value: 10 },
        display_value: 10,
        problem: null,
      });
      expect(lowBind.state.get()).toMatchObject({
        writeStatus: { kind: 'queued', seq: 1, value: 10 },
        pending: 10,
        block: null,
      });
      expect(seen).toContainEqual({
        phase: 'queued',
        status: { kind: 'queued', seq: 1, value: 10 },
      });

      stale90Req.flush(staleInvalidRecord(2, 'stale after writeLatest 10'));
      expect(await stale90P).toMatchObject({ code: 'invalid', outcome: 'refused' });
      expect(rig.http.requests).toHaveLength(0);
      expect(brkVar.get()).toMatchObject({
        writing: true,
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 1, value: 10 },
        display_value: 10,
        problem: null,
      });

      await rig.deliver(appliedBrakeOperation(1, 510));
      expect(brkVar.get()).toMatchObject({
        writing: false,
        write_phase: 'applied',
        write_status: { kind: 'applied', seq: 1, at_ms: 510, value: 10 },
        problem: null,
      });
      expect(lowBind.state.get()).toMatchObject({ pending: null, block: 'no-value' });

      brkVar.writeLatest(30);
      const next30Req = rig.http.expectOne('api/write');
      expect(next30Req.request.body).toEqual({
        run_id: '1',
        instance: 'x',
        writes: { Brake: { u: 30 } },
        targets: { Brake: { incarnation: 'brk-2', connection_id: 4 } },
      });
      next30Req.flush({ run_id: '1', operation: 3, all_queued: true });
      expect(brkVar.get()).toMatchObject({
        writing: true,
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 3, value: 30 },
        display_value: 30,
        problem: null,
      });
      await rig.deliver(appliedBrakeOperation(3, 520));
      expect(brkVar.get()).toMatchObject({
        writing: false,
        write_phase: 'applied',
        write_status: { kind: 'applied', seq: 3, at_ms: 520, value: 30 },
        problem: null,
      });

      offSeen();
      cleanup();
    });

    it('rolls back an aborted promoted current-generation enqueue to queued seq instead of stale sending', async () => {
      const { rig, brkVar, lowBind, cleanup } = await setupPendingLatestSupersededRig();

      brkVar.writeLatest(10);
      const cur10Req = rig.http.expectOne('api/write');

      const ac = new AbortController();
      const eq20P = brkVar.enqueue(20, { signal: ac.signal }).catch((e: unknown) => e);

      const seen: { phase: string; status: unknown }[] = [];
      let aborted = false;
      const offSeen = brkVar.subscribe((v) => {
        seen.push({ phase: v.write_phase, status: v.write_status });
        if (!aborted && v.write_status.kind === 'sending' && v.write_status.value === 20) {
          aborted = true;
          ac.abort();
        }
      });

      cur10Req.flush({ run_id: '1', operation: 1, all_queued: true });
      expect(aborted).toBe(true);
      expect(await eq20P).toMatchObject({ code: 'aborted', outcome: 'refused' });
      expect(rig.http.requests).toHaveLength(0);
      expect(seen).toEqual([
        { phase: 'sending', status: { kind: 'sending', value: 20 } },
        { phase: 'queued', status: { kind: 'queued', seq: 1, value: 10 } },
      ]);
      expect(brkVar.get()).toMatchObject({
        writing: true,
        write_phase: 'queued',
        write_status: { kind: 'queued', seq: 1, value: 10 },
        display_value: 10,
        problem: null,
      });

      await rig.deliver(appliedBrakeOperation(1, 510));
      expect(brkVar.get()).toMatchObject({
        writing: false,
        write_phase: 'applied',
        write_status: { kind: 'applied', seq: 1, at_ms: 510, value: 10 },
        problem: null,
      });
      expect(lowBind.state.get()).toMatchObject({ pending: null, block: 'no-value' });

      offSeen();
      cleanup();
    });
  });
});

describe('PeerOpTracker single-slot anti-spam state machine', () => {
  it('suppresses rapid duplicate Start/Stop while HTTP is in flight, releases immediately on HTTP 200 before WS, allows 1 manual re-click, and supports legitimate next operations symmetrically', async () => {
    const rig = await h.running();
    await rig.deliver(
      makePeersVars([
        { name: 'Brake', connected: false },
        { name: 'Engine', connected: true, incarnation: 'eng-1', connection_id: 1 },
      ]),
    );
    const tracker = createPeerOpTracker(rig.front);
    const target = rig.front.status.get().target!;

    // Rapid double Start (and concurrent Stop on same peer) -> only 1 HTTP POST while in flight.
    const first = tracker.start('Brake', target, { keepInputs: 'all' });
    expect(await tracker.start('Brake', target, { keepInputs: 'all' })).toBeNull();
    expect(
      await tracker.stop('Brake', target, { incarnation: 'inc-0', connection_id: 1 }),
    ).toBeNull();
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(tracker.isBusy('Brake')).toBe(true);

    // Other peer ('Engine') remains completely independent while 'Brake' is in flight.
    const engStop = tracker.stop('Engine', target, { incarnation: 'eng-1', connection_id: 1 });
    expect(tracker.get('Engine').phase).toBe('stopping');
    rig.http.expectOne('api/runs/1/peers/stop').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Engine',
      connection_id: 1,
      incarnation: 'eng-1',
      forced: false,
    });
    await engStop;
    expect(tracker.get('Engine').phase).toBe('idle');
    expect(tracker.get('Brake').phase).toBe('starting');

    const req = rig.http.expectOne('api/runs/1/peers/start');
    req.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 5,
      incarnation: 'inc-2',
    });
    await first;

    // Early HTTP 200 before WS peer update -> returns immediately to idle with 0 automatic retries.
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
    expect(rig.http.requests).toHaveLength(0);

    // Manual re-click before WS catches up IS allowed (1 HTTP POST); server enforces common admission order.
    const manualStart = tracker.start('Brake', target);
    expect(tracker.get('Brake').phase).toBe('starting');
    rig.http.expectOne('api/runs/1/peers/start').flush(
      {
        error: {
          code: 'already-active',
          message: 'peer Brake is already active',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(manualStart).rejects.toMatchObject({
      code: 'already-active',
      outcome: 'refused',
    });
    expect(tracker.get('Brake')).toEqual({
      phase: 'idle',
      busy: false,
      problem: {
        code: 'already-active',
        message: 'peer Brake is already active',
        outcome: 'refused',
      },
    });
    expect(rig.http.requests).toHaveLength(0);

    // WS confirms Brake is connected -> legitimate next Stop clears prior diagnostic and works cleanly.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 5 }]),
    );
    const stopP = tracker.stop('Brake', target, { incarnation: 'inc-2', connection_id: 5 });
    expect(tracker.get('Brake')).toEqual({ phase: 'stopping', busy: true, problem: null });
    // Duplicate Stop and concurrent Start blocked while Stop HTTP is in flight.
    expect(
      await tracker.stop('Brake', target, { incarnation: 'inc-2', connection_id: 5 }),
    ).toBeNull();
    expect(await tracker.start('Brake', target)).toBeNull();
    rig.http.expectOne('api/runs/1/peers/stop').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 5,
      incarnation: 'inc-2',
      forced: false,
    });
    await stopP;

    // Early HTTP 200 on Stop before WS disconnect -> idle immediately, 0 auto-retries.
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
    expect(rig.http.requests).toHaveLength(0);

    // Manual Stop re-click before WS disconnect sends 1 HTTP POST pinned to old target; server refuses stale stop.
    const manualStop = tracker.stop('Brake', target, { incarnation: 'inc-2', connection_id: 5 });
    rig.http.expectOne('api/runs/1/peers/stop').flush(
      {
        error: {
          code: 'unknown-participant',
          message: 'participant is not running',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(manualStop).rejects.toMatchObject({
      code: 'unknown-participant',
      outcome: 'refused',
    });
    expect(tracker.get('Brake')).toEqual({
      phase: 'idle',
      busy: false,
      problem: {
        code: 'unknown-participant',
        message: 'participant is not running',
        outcome: 'refused',
      },
    });
    expect(rig.http.requests).toHaveLength(0);

    // WS catches up with disconnect -> legitimate next Start succeeds.
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));
    const nextStart = tracker.start('Brake', target);
    rig.http.expectOne('api/runs/1/peers/start').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 6,
      incarnation: 'inc-3',
    });
    await nextStart;
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
    tracker.close();
  });

  it.each([
    { status: 409, code: 'connection-mismatch', outcome: 'refused' },
    { status: 504, code: 'peer-stop-timeout', outcome: 'unknown' },
  ])(
    'retires Stop $status on replacement before or after the reply',
    async ({ status, code, outcome }) => {
      const rig = await h.running();
      const tracker = createPeerOpTracker(rig.front);
      const run = rig.front.status.get().target!;
      const path = 'api/runs/1/peers/stop';
      const original = { incarnation: 'inc-1', connection_id: 2 };
      const show = (target?: typeof original) =>
        rig.deliver(makePeersVars([{ name: 'Brake', connected: !!target, ...target }]));

      for (const next of [
        { ...original, connection_id: 5 },
        { ...original, incarnation: 'inc-2' },
      ]) {
        for (const replaceFirst of [false, true]) {
          await show(original);
          const stop = tracker.stop('Brake', run, original);
          const req = rig.http.expectOne(path);
          expect(req.request.body).toMatchObject({ target: { peer: 'Brake', ...original } });
          if (replaceFirst) {
            await show();
            await show(next);
            expect(tracker.isBusy('Brake')).toBe(true);
            expect(await tracker.stop('Brake', run, next)).toBeNull();
            // Even if the successor disconnects, the old reply must stay retired.
            await show();
          }
          req.flush(
            { error: { code, message: 'old-stop', detail: { mutated: status === 504 } } },
            { status, statusText: status === 504 ? 'Gateway Timeout' : 'Conflict' },
          );
          await expect(stop).rejects.toMatchObject({ code, outcome });
          if (!replaceFirst) {
            const problem = { code, outcome, message: 'old-stop' };
            expect(tracker.get('Brake').problem).toEqual(problem);
            await rig.deliver(
              makePeersVars([{ name: 'Brake', connected: false, ...original, connection_id: 0 }]),
            );
            expect(tracker.get('Brake').problem).toEqual(problem);
            await show(next);
          }
          expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
          rig.http.verify();

          await show(next);
          const fresh = tracker.stop('Brake', run, next);
          const retry = rig.http.expectOne(path);
          expect(retry.request.body).toMatchObject({ target: { peer: 'Brake', ...next } });
          retry.flush({ ...run, peer: 'Brake', ...next, forced: false });
          await fresh;
          rig.http.verify();
        }
      }
      tracker.close();
    },
  );

  it('distinguishes refused vs unknown diagnostics on Start and Stop with zero auto-retry, and clears on explicit run switch/end/close without stale overwrite', async () => {
    const rig = await h.running(
      stateEvent(1, {}, { write: refusal('scenario-running', 'scenario is running') }),
    );
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 2 }]),
    );
    const tracker = createPeerOpTracker(rig.front);
    const target1 = rig.front.status.get().target!;

    // 1. Refused Start diagnostic.
    const refusedStart = tracker.start('Brake', target1);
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
    await expect(refusedStart).rejects.toBeInstanceOf(ActionError);
    expect(tracker.get('Brake')).toEqual({
      phase: 'idle',
      busy: false,
      problem: { code: 'scenario-running', message: 'scenario running', outcome: 'refused' },
    });
    expect(rig.http.requests).toHaveLength(0);

    // 2. Unknown Stop diagnostic (504 mutated:true).
    const unknownStop = tracker.stop('Brake', target1, { incarnation: 'inc-1', connection_id: 2 });
    rig.http.expectOne('api/runs/1/peers/stop').flush(
      {
        error: {
          code: 'peer-stop-timeout',
          message: 'peer stop timed out',
          detail: { mutated: true },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await expect(unknownStop).rejects.toMatchObject({
      code: 'peer-stop-timeout',
      outcome: 'unknown',
    });
    expect(tracker.get('Brake')).toEqual({
      phase: 'idle',
      busy: false,
      problem: { code: 'peer-stop-timeout', message: 'peer stop timed out', outcome: 'unknown' },
    });
    expect(rig.http.requests).toHaveLength(0);

    // 3. Explicit Run switch while Run 1 Start is in flight: old Run 1 error MUST NOT overwrite Run 2 op or diagnostic.
    const oldStart = tracker.start('Brake', target1);
    const oldReq = rig.http.expectOne('api/runs/1/peers/start');
    expect(tracker.get('Brake').phase).toBe('starting');

    await rig.deliver({
      type: 'session',
      session: summary({ launcher_state: stateEvent(2) }, '2'),
    });
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });

    const target2 = rig.front.status.get().target!;
    expect(target2).toEqual({ instance: 'x', run_id: '2' });
    const newStart = tracker.start('Brake', target2);
    const newReq = rig.http.expectOne('api/runs/2/peers/start');
    expect(tracker.get('Brake').phase).toBe('starting');

    // Old Run 1 HTTP fails late with 504 -> Run 2's in-flight 'starting' slot stays untouched!
    oldReq.flush(
      {
        error: {
          code: 'peer-start-timeout',
          message: 'stale run 1 timeout',
          detail: { mutated: true },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await expect(oldStart).rejects.toMatchObject({
      code: 'peer-start-timeout',
      outcome: 'unknown',
    });
    expect(tracker.get('Brake')).toEqual({ phase: 'starting', busy: true, problem: null });

    // Run 2's own op settles with a refused diagnostic; then a stale Run 2 op cannot overwrite Run 3's diagnostic.
    newReq.flush(
      {
        error: {
          code: 'already-active',
          message: 'run 2 active',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(newStart).rejects.toMatchObject({ code: 'already-active', outcome: 'refused' });
    expect(tracker.get('Brake')).toEqual({
      phase: 'idle',
      busy: false,
      problem: { code: 'already-active', message: 'run 2 active', outcome: 'refused' },
    });

    // 4. Explicit Run switch where Run 3 already recorded a diagnostic before Run 2's late completion arrives.
    const run2Stop = tracker.stop('Brake', target2, { incarnation: 'inc-2', connection_id: 3 });
    const run2StopReq = rig.http.expectOne('api/runs/2/peers/stop');
    await rig.deliver({
      type: 'session',
      session: summary({ launcher_state: stateEvent(3) }, '3'),
    });
    const target3 = rig.front.status.get().target!;
    const run3Start = tracker.start('Brake', target3);
    rig.http.expectOne('api/runs/3/peers/start').flush(
      {
        error: {
          code: 'launcher-unsupported',
          message: 'run 3 unsupported',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(run3Start).rejects.toMatchObject({ code: 'launcher-unsupported' });
    run2StopReq.flush({
      instance: 'x',
      run_id: '2',
      peer: 'Brake',
      connection_id: 3,
      incarnation: 'inc-2',
      forced: false,
    });
    await run2Stop;
    // Run 3's diagnostic stays intact (not cleared by Run 2's late 200).
    expect(tracker.get('Brake')).toEqual({
      phase: 'idle',
      busy: false,
      problem: {
        code: 'launcher-unsupported',
        message: 'run 3 unsupported',
        outcome: 'refused',
      },
    });

    // 5. Run end clears slot and ignores late error from the ended run.
    const endStart = tracker.start('Brake', target3);
    const endReq = rig.http.expectOne('api/runs/3/peers/start');
    await rig.deliver({
      type: 'session',
      session: summary(
        {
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
          result: {
            end: 'stopped',
            result: 'stopped',
            ok: true,
            message: 'stopped',
            scenario: null,
          },
        },
        '3',
      ),
    });
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
    endReq.flush(
      {
        error: {
          code: 'peer-start-timeout',
          message: 'late after end',
          detail: { mutated: true },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await expect(endStart).rejects.toMatchObject({ code: 'peer-start-timeout' });
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });

    // 6. close() during in-flight op clears state and prevents late completion notifications/writes.
    await rig.deliver({
      type: 'session',
      session: summary({ launcher_state: stateEvent(4) }, '4'),
    });
    const target4 = rig.front.status.get().target!;
    let notifyCount = 0;
    tracker.subscribe(() => {
      notifyCount += 1;
    });
    const closeStart = tracker.start('Brake', target4);
    const closeReq = rig.http.expectOne('api/runs/4/peers/start');
    const beforeCloseNotifies = notifyCount;
    tracker.close();
    closeReq.flush(
      {
        error: {
          code: 'peer-start-timeout',
          message: 'late after close',
          detail: { mutated: true },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await expect(closeStart).rejects.toMatchObject({ code: 'peer-start-timeout' });
    expect(notifyCount).toBe(beforeCloseNotifies);
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });

    // 7. Reentrant close() inside subscribe listener aborts before sending any HTTP request.
    const tracker2 = createPeerOpTracker(rig.front);
    tracker2.subscribe(() => {
      tracker2.close();
    });
    expect(await tracker2.start('Brake', target4)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);
  });

  it('2-screen late Start 200 after B stopped inc-2/5 stays busy during in-flight HTTP, releases immediately on 200, and next legitimate Start succeeds', async () => {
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
    // Still in flight -> stays busy and suppresses duplicates (0 extra HTTP).
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(await tracker.start('Brake', target)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    // Tab A's delayed HTTP 200 arrives for inc-2/5 -> immediately unlocks to idle.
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

    // Next legitimate Start on Brake succeeds cleanly (and returns to idle immediately on HTTP 200).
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
    expect(tracker.get('Brake').phase).toBe('idle');
    expect(rig.http.requests).toHaveLength(0);
    tracker.close();
  });

  it('2-screen delayed Start A stays busy while in flight across B inc-1/3 connect/disconnect, releases on HTTP 200 with 0 auto-retries, allows 1 manual re-click, and next legitimate op works', async () => {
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
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(await tracker.start('Brake', target)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    // Tab A's Start succeeds with inc-2/5 and HTTP 200 arrives BEFORE WS delivers inc-2/5 -> unlocks to idle immediately.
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
    expect(rig.http.requests).toHaveLength(0);

    // WS later delivers inc-2/5 connected -> disconnected, and next legitimate Start works immediately.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 5 }]),
      makePeersVars([{ name: 'Brake', connected: false }]),
    );
    const nextStart = tracker.start('Brake', target);
    rig.http.expectOne('api/runs/1/peers/start').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 6,
      incarnation: 'inc-3',
    });
    await nextStart;
    expect(tracker.get('Brake').phase).toBe('idle');
    tracker.close();
  });

  it('handles WS-before-HTTP same-batch races, symmetric Stop races, same-run WS reconnect without premature release, and instance-change reset', async () => {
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
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(await tracker.start('Brake', target)).toBeNull();
    req1.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 5,
      incarnation: 'inc-2',
    });
    await s1;
    expect(tracker.get('Brake').phase).toBe('idle');

    // 2. Symmetric Stop: HTTP 200 early releases to idle immediately; WS delivers Tab B's restart inc-5/11; next Stop works.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-4', connection_id: 9 }]),
    );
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
    expect(tracker.get('Brake').phase).toBe('idle');
    expect(rig.http.requests).toHaveLength(0);

    // Tab B already restarted inc-5/11 -> next Stop on inc-5/11 works.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-5', connection_id: 11 }]),
    );
    const stop2 = tracker.stop('Brake', target, { incarnation: 'inc-5', connection_id: 11 });
    const stopReq2 = rig.http.expectOne('api/runs/1/peers/stop');
    // Same-batch [disconnected, inc-6/12 connected] while Stop is in flight keeps slot busy until HTTP 200.
    await rig.deliver(
      makePeersVars([{ name: 'Brake', connected: false }]),
      makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-6', connection_id: 12 }]),
    );
    expect(tracker.get('Brake').phase).toBe('stopping');
    expect(
      await tracker.stop('Brake', target, { incarnation: 'inc-6', connection_id: 12 }),
    ).toBeNull();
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

    // 3. Server restart (`instance` changes 'x' -> 'y' even with same run_id '1') explicitly switches Run,
    //    clears in-flight slot, and blocks stale completion from the old instance.
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));
    const s4 = tracker.start('Brake', target);
    const req4 = rig.http.expectOne('api/runs/1/peers/start');
    await rig.deliver(
      helloMsg({
        instance: 'y',
        allowed: serverAllowed(5, alreadyRunning),
        session: summary({ launcher_state: stateEvent(4) }, '1'),
      }),
      { type: 'synced', run_id: '1', last_seq: 70 },
    );
    expect(rig.front.status.get().target).toEqual({ instance: 'y', run_id: '1' });
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
    req4.flush(
      {
        error: {
          code: 'peer-start-timeout',
          message: 'old instance timeout',
          detail: { mutated: true },
        },
      },
      { status: 504, statusText: 'Gateway Timeout' },
    );
    await expect(s4).rejects.toMatchObject({ code: 'peer-start-timeout', outcome: 'unknown' });
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });

    // 4. WS disconnect during in-flight Start on SAME run does NOT prematurely release the in-flight slot.
    const targetY = rig.front.status.get().target!;
    await rig.deliver(makePeersVars([{ name: 'Brake', connected: false }]));
    const s3 = tracker.start('Brake', targetY);
    const req3 = rig.http.expectOne('api/runs/1/peers/start');
    rig.socket.close();
    await vi.advanceTimersByTimeAsync(ANSWER_MS);
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(await tracker.start('Brake', targetY)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);
    req3.flush({
      instance: 'y',
      run_id: '1',
      peer: 'Brake',
      connection_id: 13,
      incarnation: 'inc-7',
    });
    await s3;
    expect(tracker.get('Brake').phase).toBe('idle');
    tracker.close();
  });

  it('stays busy across 64/65+ transitions and row disappearance while HTTP is in flight, and unlocks immediately on late HTTP 200 without sticking', async () => {
    const rig = await h.running();
    await rig.deliver(makePeersVars([]));
    const tracker = createPeerOpTracker(rig.front);
    const target = rig.front.status.get().target!;

    // 1. 65-item two-screen churn + row disappearance [] while Start HTTP is held.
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
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(await tracker.start('Brake', target)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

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

    // 2. 64-boundary churn + row disappearance -> releases cleanly when HTTP 200 arrives.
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
    expect(rig.http.requests).toHaveLength(0);
    tracker.close();
  });

  it('preserves in-flight Start and Stop across Control Watch connecting, same-socket resync with valid helloMsg (online/same Run), and temporary target absence', async () => {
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

    // 1. Control Watch connecting -> ready during in-flight Start keeps slot busy until HTTP 200, then unlocks cleanly.
    const rig = await h.running();
    const low = tryGetLowClient(rig.front)!;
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
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(await tracker.start('Brake', target)).toBeNull();
    await rig.deliver(makeControlWatchVars('ready', []));
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(rig.http.requests).toHaveLength(0);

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

    // 2. Control Watch connecting -> ready during in-flight Stop keeps slot busy until HTTP 200, then unlocks cleanly.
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
    expect(tracker.get('Brake').phase).toBe('stopping');
    expect(
      await tracker.stop('Brake', target, { incarnation: 'inc-166', connection_id: 166 }),
    ).toBeNull();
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
    expect(tracker.get('Brake').phase).toBe('stopping');
    expect(rig.http.requests).toHaveLength(0);
    stopReq1.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 166,
      incarnation: 'inc-166',
      forced: false,
    });
    await stop1;
    expect(tracker.get('Brake').phase).toBe('idle');
    expect(rig.http.requests).toHaveLength(0);
    await rig.deliver(makeControlWatchVars('ready', []));

    // 3. Same-socket WS `resync` (`slow-client`) + valid `helloMsg` (with allowed/replay/runtime) + `synced`
    //    on the same Run must stay on the same WS connection (epoch unchanged, online, same Run),
    //    must NOT prematurely release in-flight Start or Stop, and must return to idle on HTTP 200.
    const epochBeforeResync = low.connection.epoch.get();
    const startResync = tracker.start('Brake', target);
    const reqResync = rig.http.expectOne('api/runs/1/peers/start');
    await rig.deliver(
      { type: 'resync', message: 'slow-client' },
      helloMsg({
        allowed: serverAllowed(3, alreadyRunning),
        session: summary({
          launcher_state: stateEvent(2),
          variables: makeControlWatchVars('ready', []).variables,
        }),
      }),
      { type: 'synced', run_id: '1', last_seq: 50 },
    );
    // Explicitly assert same WS connection (no restart), online link, and same Run target.
    expect(low.connection.epoch.get()).toBe(epochBeforeResync);
    expect(rig.socket.closedByClient).toBe(false);
    expect(low.session.notices.get()).toEqual([]);
    expect(rig.front.status.get().link).toBe('online');
    expect(rig.front.status.get().target).toEqual({ instance: 'x', run_id: '1' });
    // In-flight Start was NOT released by same-run resync; duplicate Start is still suppressed.
    expect(tracker.get('Brake').phase).toBe('starting');
    expect(await tracker.start('Brake', target)).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    reqResync.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 171,
      incarnation: 'post-resync',
    });
    await startResync;
    expect(tracker.get('Brake').phase).toBe('idle');

    // Symmetric Stop across same-socket WS `resync` + valid `helloMsg` + `synced`.
    await rig.deliver(
      makeControlWatchVars('ready', [
        {
          name: 'Brake',
          connected: true,
          step0_eligible: false,
          incarnation: 'post-resync',
          connection_id: 171,
        },
      ]),
    );
    const stopResync = tracker.stop('Brake', target, {
      incarnation: 'post-resync',
      connection_id: 171,
    });
    const stopReqResync = rig.http.expectOne('api/runs/1/peers/stop');
    await rig.deliver(
      { type: 'resync', message: 'slow-client' },
      helloMsg({
        allowed: serverAllowed(4, alreadyRunning),
        session: summary({
          launcher_state: stateEvent(3),
          variables: makeControlWatchVars('ready', [
            {
              name: 'Brake',
              connected: true,
              step0_eligible: false,
              incarnation: 'post-resync',
              connection_id: 171,
            },
          ]).variables,
        }),
      }),
      { type: 'synced', run_id: '1', last_seq: 60 },
    );
    expect(low.connection.epoch.get()).toBe(epochBeforeResync);
    expect(rig.socket.closedByClient).toBe(false);
    expect(low.session.notices.get()).toEqual([]);
    expect(rig.front.status.get().link).toBe('online');
    expect(rig.front.status.get().target).toEqual({ instance: 'x', run_id: '1' });
    expect(tracker.get('Brake').phase).toBe('stopping');
    expect(
      await tracker.stop('Brake', target, { incarnation: 'post-resync', connection_id: 171 }),
    ).toBeNull();
    expect(rig.http.requests).toHaveLength(0);

    stopReqResync.flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 171,
      incarnation: 'post-resync',
      forced: false,
    });
    await stopResync;
    expect(tracker.get('Brake').phase).toBe('idle');

    // Next legitimate Start after resync succeeds.
    const afterResync = tracker.start('Brake', target);
    rig.http.expectOne('api/runs/1/peers/start').flush({
      instance: 'x',
      run_id: '1',
      peer: 'Brake',
      connection_id: 172,
      incarnation: 'next-ok',
    });
    await afterResync;
    expect(tracker.get('Brake').phase).toBe('idle');
    tracker.close();

    // 4. Temporary target absence (`target: null` while run stays active) MUST NOT release in-flight slot
    //    on a non-low Front, and subsequent explicit switch to a different run_id or instance MUST clear
    //    and block stale completion.
    const statusCell = new Writable<FrontStatus>({
      link: 'online',
      run: 'running',
      run_id: '1',
      target: { instance: 'inst-1', run_id: '1' },
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    const startPeerSpy = vi.fn<Front['run']['startPeer']>();
    const stopPeerSpy = vi.fn<Front['run']['stopPeer']>();
    const stubFront = {
      status: statusCell.readonly(),
      run: {
        startPeer: startPeerSpy,
        stopPeer: stopPeerSpy,
      },
    } as unknown as Front;

    let resolveStart!: (res: PeerStartResponse) => void;
    startPeerSpy.mockImplementationOnce(
      () =>
        new Promise<PeerStartResponse>((resolve) => {
          resolveStart = resolve;
        }),
    );
    const stubTracker = createPeerOpTracker(stubFront);
    const stubTarget1 = { instance: 'inst-1', run_id: '1' };
    const pTemp = stubTracker.start('Brake', stubTarget1);
    expect(stubTracker.get('Brake').phase).toBe('starting');

    // Target becomes temporarily unavailable (`null`) during reconnect while run stays active.
    statusCell.set({ ...statusCell.get(), link: 'connecting', target: null });
    expect(stubTracker.get('Brake').phase).toBe('starting');
    expect(await stubTracker.start('Brake', stubTarget1)).toBeNull();
    expect(startPeerSpy).toHaveBeenCalledTimes(1);

    // Same run target comes back -> still busy until HTTP settles.
    statusCell.set({ ...statusCell.get(), link: 'online', target: stubTarget1 });
    expect(stubTracker.get('Brake').phase).toBe('starting');
    expect(await stubTracker.start('Brake', stubTarget1)).toBeNull();
    expect(startPeerSpy).toHaveBeenCalledTimes(1);

    resolveStart({
      instance: 'inst-1',
      run_id: '1',
      peer: 'Brake',
      connection_id: 8,
      incarnation: 'inc-8',
    });
    await pTemp;
    expect(stubTracker.get('Brake').phase).toBe('idle');

    // Temporary target absence followed by explicit switch to run_id '2' MUST clear and reject stale overwrite.
    let rejectOld!: (err: unknown) => void;
    stopPeerSpy.mockImplementationOnce(
      () =>
        new Promise<PeerStopResponse>((_resolve, reject) => {
          rejectOld = reject;
        }),
    );
    const pOldAfterNull = stubTracker.stop('Brake', stubTarget1, {
      incarnation: 'inc-8',
      connection_id: 8,
    });
    statusCell.set({ ...statusCell.get(), link: 'connecting', target: null });
    expect(stubTracker.get('Brake').phase).toBe('stopping');
    statusCell.set({
      ...statusCell.get(),
      link: 'online',
      run: 'running',
      run_id: '2',
      target: { instance: 'inst-1', run_id: '2' },
    });
    expect(stubTracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
    rejectOld(new ActionError('peer-stop-timeout', 'stale run 1 timeout', 'unknown'));
    await expect(pOldAfterNull).rejects.toMatchObject({ code: 'peer-stop-timeout' });
    expect(stubTracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
    stubTracker.close();
  });

  it('clears in-flight Start/Stop when resync hello reports an ended or crashed session while another screen is starting the next run, and classifies 503 peer-op-busy mutated:false as refused without loosening ambiguous 503s', async () => {
    // 1. Both Start and Stop: same-run resync -> hello reports old session ended (or crashed) while
    //    allowed.start.reason === 'starting' makes front.status { run: 'starting', target: null }.
    //    Old in-flight op must clear immediately, late 409 mutated:true must NOT leave a stale diagnostic,
    //    and once the new run arrives, the next legitimate operation works cleanly.
    for (const stop of [false, true]) {
      for (const endKind of ['ended', 'crashed'] as const) {
        const rig = await h.running();
        const low = tryGetLowClient(rig.front)!;
        await rig.deliver(
          makePeersVars(
            stop
              ? [{ name: 'Brake', connected: true, incarnation: 'orig', connection_id: 164 }]
              : [{ name: 'Brake', connected: false }],
          ),
        );
        const tracker = createPeerOpTracker(rig.front);
        const target1 = rig.front.status.get().target!;
        const pending = stop
          ? tracker.stop('Brake', target1, { incarnation: 'orig', connection_id: 164 })
          : tracker.start('Brake', target1);
        const req = rig.http.expectOne(stop ? 'api/runs/1/peers/stop' : 'api/runs/1/peers/start');

        const startingRefusal = refusal('starting', 'a run is starting');
        const nextAllowed = serverAllowed(2, startingRefusal, startingRefusal, startingRefusal);
        const endedSession = summary({
          state: endKind === 'ended' ? 'ended' : 'crashed',
          phase: 'ended',
          allowed: nextAllowed,
          launcher: {
            ...summary().launcher,
            running: false,
            process_alive: false,
            exit_code: endKind === 'ended' ? 0 : 1,
          },
          result:
            endKind === 'ended'
              ? {
                  end: 'stopped',
                  result: 'stopped',
                  ok: true,
                  message: 'stopped',
                  scenario: null,
                }
              : null,
        });

        await rig.deliver({ type: 'resync', message: 'slow-client' });
        await rig.deliver(
          helloMsg({
            session: endedSession,
            allowed: nextAllowed,
            replay: { after_stream_seq: null },
          }),
        );
        await rig.deliver({ type: 'synced', run_id: '1', last_seq: 50 });

        expect(rig.front.status.get()).toMatchObject({
          link: 'online',
          run: 'starting',
          target: null,
        });
        expect(runOutcome(low.session.session.get()!)).toBe(endKind);
        expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });

        req.flush(
          {
            error: {
              code: stop ? 'peer-stop-cancelled' : 'peer-start-cancelled',
              message: 'cancelled after run end',
              detail: { mutated: true },
            },
          },
          { status: 409, statusText: 'Conflict' },
        );
        await expect(pending).rejects.toMatchObject({
          code: stop ? 'peer-stop-cancelled' : 'peer-start-cancelled',
          outcome: 'unknown',
        });
        expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });

        // Once the new run ('2') arrives, the next legitimate operation dispatches cleanly.
        await rig.deliver({
          type: 'session',
          session: summary({ launcher_state: stateEvent(2) }, '2'),
        });
        const target2 = rig.front.status.get().target!;
        expect(target2).toEqual({ instance: 'x', run_id: '2' });
        const run2Start = tracker.start('Brake', target2);
        rig.http.expectOne('api/runs/2/peers/start').flush({
          instance: 'x',
          run_id: '2',
          peer: 'Brake',
          connection_id: 200,
          incarnation: 'run2-inc',
        });
        await run2Start;
        expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
        rig.http.verify();
        tracker.close();
        rig.front.close();
      }
    }

    // 2. 503 peer-op-busy classification boundary on both Start and Stop:
    //    - 503 peer-op-busy with detail.mutated: false -> refused (0 auto-retries)
    //    - 503 peer-op-busy with detail.mutated: true -> unknown
    //    - 503 peer-op-busy without detail.mutated: false -> unknown
    //    - unrelated 503 with detail.mutated: false -> unknown
    for (const stop of [false, true]) {
      const rig = await h.running();
      await rig.deliver(
        makePeersVars(
          stop
            ? [{ name: 'Brake', connected: true, incarnation: 'orig', connection_id: 164 }]
            : [{ name: 'Brake', connected: false }],
        ),
      );
      const tracker = createPeerOpTracker(rig.front);
      const target = rig.front.status.get().target!;
      const path = stop ? 'api/runs/1/peers/stop' : 'api/runs/1/peers/start';
      const invoke = () =>
        stop
          ? tracker.stop('Brake', target, { incarnation: 'orig', connection_id: 164 })
          : tracker.start('Brake', target);

      const pRefused = invoke();
      rig.http.expectOne(path).flush(
        {
          error: {
            code: 'peer-op-busy',
            message: 'another peer operation is in progress',
            detail: { mutated: false },
          },
        },
        { status: 503, statusText: 'Service Unavailable' },
      );
      await expect(pRefused).rejects.toMatchObject({ code: 'peer-op-busy', outcome: 'refused' });
      expect(tracker.get('Brake')).toEqual({
        phase: 'idle',
        busy: false,
        problem: {
          code: 'peer-op-busy',
          message: 'another peer operation is in progress',
          outcome: 'refused',
        },
      });
      rig.http.verify();

      const pMutatedTrue = invoke();
      rig.http.expectOne(path).flush(
        {
          error: {
            code: 'peer-op-busy',
            message: 'ambiguous busy',
            detail: { mutated: true },
          },
        },
        { status: 503, statusText: 'Service Unavailable' },
      );
      await expect(pMutatedTrue).rejects.toMatchObject({
        code: 'peer-op-busy',
        outcome: 'unknown',
      });
      expect(tracker.get('Brake').problem?.outcome).toBe('unknown');

      const pNoDetail = invoke();
      rig.http.expectOne(path).flush(
        {
          error: {
            code: 'peer-op-busy',
            message: 'busy without detail',
          },
        },
        { status: 503, statusText: 'Service Unavailable' },
      );
      await expect(pNoDetail).rejects.toMatchObject({ code: 'peer-op-busy', outcome: 'unknown' });
      expect(tracker.get('Brake').problem?.outcome).toBe('unknown');

      const pOther503 = invoke();
      rig.http.expectOne(path).flush(
        {
          error: {
            code: 'service-unavailable',
            message: 'generic 503',
            detail: { mutated: false },
          },
        },
        { status: 503, statusText: 'Service Unavailable' },
      );
      await expect(pOther503).rejects.toMatchObject({
        code: 'service-unavailable',
        outcome: 'unknown',
      });
      expect(tracker.get('Brake').problem?.outcome).toBe('unknown');

      // Next legitimate operation clears the prior diagnostic and succeeds.
      const pOk = invoke();
      rig.http.expectOne(path).flush(
        stop
          ? {
              instance: 'x',
              run_id: '1',
              peer: 'Brake',
              connection_id: 164,
              incarnation: 'orig',
              forced: false,
            }
          : {
              instance: 'x',
              run_id: '1',
              peer: 'Brake',
              connection_id: 165,
              incarnation: 'new',
            },
      );
      await pOk;
      expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
      rig.http.verify();
      tracker.close();
      rig.front.close();
    }
  });

  it('ignores stale-run start/stop before touching the current run slot, preserves diagnostics with zero HTTP, and lets the next legitimate operation run once', async () => {
    const rig = await h.running();
    const target1 = rig.front.status.get().target!;

    // Switch to Run 2 and record a Run 2 diagnostic on Brake.
    await rig.deliver({
      type: 'session',
      session: summary({ launcher_state: stateEvent(2) }, '2'),
    });
    await rig.deliver(
      makePeersVars(
        [{ name: 'Brake', connected: true, incarnation: 'inc-2', connection_id: 22 }],
        '2',
      ),
    );
    const target2 = rig.front.status.get().target!;
    expect(target2).toEqual({ instance: 'x', run_id: '2' });

    const tracker = createPeerOpTracker(rig.front);
    const failRun2 = tracker.start('Brake', target2);
    rig.http.expectOne('api/runs/2/peers/start').flush(
      {
        error: {
          code: 'already-active',
          message: 'run 2 active',
          detail: { mutated: false },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await expect(failRun2).rejects.toMatchObject({ code: 'already-active', outcome: 'refused' });
    const expectedDiagnostic: PeerOpState = {
      phase: 'idle',
      busy: false,
      problem: { code: 'already-active', message: 'run 2 active', outcome: 'refused' },
    };
    expect(tracker.get('Brake')).toEqual(expectedDiagnostic);

    let notifyCount = 0;
    tracker.subscribe(() => {
      notifyCount += 1;
    });

    // Stale Run 1 or mismatched-instance start/stop must NOT enter Run 2's slot, clobber its diagnostic,
    // emit notifications, suppress legitimate Run 2 operations, or send HTTP.
    expect(await tracker.start('Brake', target1)).toBeNull();
    expect(
      await tracker.stop('Brake', target1, { incarnation: 'inc-1', connection_id: 1 }),
    ).toBeNull();
    expect(await tracker.start('Brake', { instance: 'other', run_id: '2' })).toBeNull();
    expect(
      await tracker.stop(
        'Brake',
        { instance: 'other', run_id: '2' },
        { incarnation: 'inc-2', connection_id: 22 },
      ),
    ).toBeNull();
    expect(notifyCount).toBe(0);
    expect(rig.http.requests).toHaveLength(0);
    expect(tracker.get('Brake')).toEqual(expectedDiagnostic);

    // Next legitimate Run 2 operation executes immediately (1 HTTP POST) and clears the diagnostic on 200.
    const nextStop = tracker.stop('Brake', target2, { incarnation: 'inc-2', connection_id: 22 });
    expect(tracker.get('Brake').phase).toBe('stopping');
    rig.http.expectOne('api/runs/2/peers/stop').flush({
      instance: 'x',
      run_id: '2',
      peer: 'Brake',
      connection_id: 22,
      incarnation: 'inc-2',
      forced: false,
    });
    await expect(nextStop).resolves.toMatchObject({
      instance: 'x',
      run_id: '2',
      peer: 'Brake',
      connection_id: 22,
      incarnation: 'inc-2',
      forced: false,
    });
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });

    // Once Run 2 ends, stale-target calls still do not allocate busy state or send HTTP.
    await rig.deliver({
      type: 'session',
      session: summary(
        {
          state: 'ended',
          phase: 'ended',
          launcher: {
            ...summary().launcher,
            running: false,
            process_alive: false,
            exit_code: 0,
          },
          result: {
            end: 'stopped',
            result: 'stopped',
            ok: true,
            message: 'stopped',
            scenario: null,
          },
        },
        '2',
      ),
    });
    expect(await tracker.start('Brake', target2)).toBeNull();
    expect(
      await tracker.stop('Brake', target2, { incarnation: 'inc-2', connection_id: 22 }),
    ).toBeNull();
    expect(rig.http.requests).toHaveLength(0);
    expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
    tracker.close();
  });

  it('isolates throwing tracker subscribers via ErrorSink so busy never sticks, HTTP 200 never turns unknown, and subsequent subscribers and operations keep working', async () => {
    const fakeSockets = new FakeWebSockets();
    const http = new FakeHttp();
    const sinkErrors: unknown[] = [];
    const frontP = connectWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      waitForSync: false,
      http: http.transport,
      socket: fakeSockets.factory,
      answerTimeoutMs: ANSWER_MS,
      onError: (err) => {
        sinkErrors.push(err);
      },
    });
    http.expectOne('api/app').flush(h.app());
    const front = await frontP;
    const socket = fakeSockets.last();
    socket.open();
    let streamSeq = 0;
    const deliver = async (...messages: Record<string, unknown>[]) => {
      for (const msg of messages) {
        socket.send({ ...msg, stream_seq: ++streamSeq });
      }
      await vi.advanceTimersByTimeAsync(BATCH_MS);
    };

    try {
      await deliver(
        helloMsg({ session: summary(), allowed: serverAllowed(3, alreadyRunning) }),
        h.event(stateEvent(1)),
        { type: 'synced', run_id: '1', last_seq: 40 },
        makePeersVars([{ name: 'Brake', connected: true, incarnation: 'inc-1', connection_id: 5 }]),
      );

      const tracker = createPeerOpTracker(front);
      const target = front.status.get().target!;
      const observed: PeerOpState[] = [];
      tracker.subscribe(() => {
        throw new Error('subscriber-boom');
      });
      tracker.subscribe(() => {
        observed.push(tracker.get('Brake'));
      });

      // 1. Start: throwing subscriber on busy and HTTP 200 idle does not stick busy or flip success to unknown.
      const startP = tracker.start('Brake', target);
      expect(tracker.get('Brake')).toEqual({ phase: 'starting', busy: true, problem: null });
      expect(observed).toEqual([{ phase: 'starting', busy: true, problem: null }]);
      expect(sinkErrors).toHaveLength(1);
      http.expectOne('api/runs/1/peers/start').flush({
        instance: 'x',
        run_id: '1',
        peer: 'Brake',
        connection_id: 6,
        incarnation: 'inc-2',
      });
      await expect(startP).resolves.toMatchObject({
        instance: 'x',
        run_id: '1',
        peer: 'Brake',
        connection_id: 6,
        incarnation: 'inc-2',
      });
      expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
      expect(observed).toEqual([
        { phase: 'starting', busy: true, problem: null },
        { phase: 'idle', busy: false, problem: null },
      ]);
      expect(sinkErrors).toHaveLength(2);

      // 2. Symmetric Stop: throwing subscriber still lets subsequent listener observe transitions and resolves cleanly.
      const stopP = tracker.stop('Brake', target, { incarnation: 'inc-2', connection_id: 6 });
      expect(tracker.get('Brake')).toEqual({ phase: 'stopping', busy: true, problem: null });
      http.expectOne('api/runs/1/peers/stop').flush({
        instance: 'x',
        run_id: '1',
        peer: 'Brake',
        connection_id: 6,
        incarnation: 'inc-2',
        forced: false,
      });
      await expect(stopP).resolves.toMatchObject({
        instance: 'x',
        run_id: '1',
        peer: 'Brake',
        connection_id: 6,
        incarnation: 'inc-2',
        forced: false,
      });
      expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
      expect(observed.slice(-2)).toEqual([
        { phase: 'stopping', busy: true, problem: null },
        { phase: 'idle', busy: false, problem: null },
      ]);
      expect(sinkErrors).toHaveLength(4);

      // 3. Error transition + clearProblem + next legitimate op keep working with throwing subscriber.
      const refusedP = tracker.start('Brake', target);
      http.expectOne('api/runs/1/peers/start').flush(
        {
          error: {
            code: 'already-active',
            message: 'still active',
            detail: { mutated: false },
          },
        },
        { status: 409, statusText: 'Conflict' },
      );
      await expect(refusedP).rejects.toMatchObject({ code: 'already-active', outcome: 'refused' });
      expect(observed.at(-1)).toEqual({
        phase: 'idle',
        busy: false,
        problem: { code: 'already-active', message: 'still active', outcome: 'refused' },
      });

      tracker.clearProblem('Brake');
      expect(tracker.get('Brake')).toEqual({ phase: 'idle', busy: false, problem: null });
      expect(observed.at(-1)).toEqual({ phase: 'idle', busy: false, problem: null });

      const nextP = tracker.start('Brake', target);
      http.expectOne('api/runs/1/peers/start').flush({
        instance: 'x',
        run_id: '1',
        peer: 'Brake',
        connection_id: 7,
        incarnation: 'inc-3',
      });
      await expect(nextP).resolves.toMatchObject({ connection_id: 7, incarnation: 'inc-3' });
      expect(sinkErrors.every((e) => e instanceof Error && e.message === 'subscriber-boom')).toBe(
        true,
      );
      http.verify();
      tracker.close();
    } finally {
      front.close();
    }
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
