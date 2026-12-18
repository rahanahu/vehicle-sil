import { getLowClient } from './front-low';
import { createClient } from './client';
import { BATCH_MS } from './connection';
import { connectWithTransport } from './front';
import { actionError } from './front-actions';
import { ActionError } from './front-types';
import { HttpError, HttpRequest, HttpTransport, fetchTransport } from './http';
import { readServerMessage } from './protocol/server';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import {
  ANSWER_MS,
  alreadyRunning,
  commandEvent,
  helloMsg,
  notRunning,
  ok,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  useFrontHarness,
} from './testing/front-harness';
import {
  makeStateEventMsg,
  makeValuesMsg,
  makeVarDef,
  makeVarHello,
  makeVarSession,
  makeVariablesSummary,
} from './testing/variables-harness';

interface NodeBuiltinProcess {
  getBuiltinModule?: (id: string) => unknown;
}

function getNodeGc(): () => void {
  const proc = (globalThis as { process?: NodeBuiltinProcess }).process;
  const v8 = proc?.getBuiltinModule?.('v8') as
    { setFlagsFromString?: (flags: string) => void } | undefined;
  const vm = proc?.getBuiltinModule?.('vm') as
    { runInNewContext?: (code: string) => unknown } | undefined;
  v8?.setFlagsFromString?.('--expose_gc');
  const gc = vm?.runInNewContext?.('gc');
  if (typeof gc !== 'function') {
    throw new Error('Node gc() unavailable');
  }
  return gc as () => void;
}

function makeCanRetentionFixture(atNsLiteral: number | string = 0) {
  return {
    available: true,
    recording: true,
    closed: false,
    clean_close: true,
    max_bytes: 65536,
    retained_bytes: 128,
    chunk_count: 1,
    total_frames: 1,
    retained_frames: 1,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: 1,
    oldest_at_ns: atNsLiteral,
    latest_at_ns: atNsLiteral,
    oldest_ms: 0,
    latest_ms: 0,
  };
}

describe('PR2 regressions', () => {
  const { app, event, open, running, track } = useFrontHarness();

  describe('1. R1 & R2 (Time ops & CAS)', () => {
    it('1.1 sends if_time_epoch on standalone step(1) while paused at t=0, time_epoch=1 and rejects future-pause as refused', async () => {
      const rig = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: 0, paused_at_ns: 0, time_epoch: 1 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );
      await rig.deliver(event(commandEvent(50, 'run_until', null, { at_ms: 1000, time_epoch: 1 })));

      const step = rig.front.time.step(1);
      step.catch(() => undefined);

      const req = rig.http.expectOne('api/time');
      const body = req.request.body as {
        command: string;
        id?: number;
        ms?: number;
        if_time_epoch?: number;
      };
      expect(body).toMatchObject({ command: 'step', ms: 1, if_time_epoch: 1, wait: true });

      req.flush({
        run_id: '1',
        command: body,
        decision: {
          accepted: false,
          command: 'step',
          id: body.id ?? 1,
          seq: 60,
          reason: 'future-pause',
          message: 'a future pause target is already scheduled',
          time_epoch: 1,
        },
      });
      await expect(step).rejects.toMatchObject({
        code: 'future-pause',
        outcome: 'refused',
      });
    });

    it('1.2 refuses standalone step(10) locally when paused_at_ns === null while paused === true without sending POST /api/time', async () => {
      const rig = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: null, paused_at_ns: null, time_epoch: 1 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );

      const step = rig.front.time.step(10);
      step.catch(() => undefined);

      rig.http.expectNone('api/time');
      await expect(step).rejects.toMatchObject({ outcome: 'refused' });
    });

    it('1.3a strict stop proof: step(10) at time_epoch=2 must NOT resolve on overshoot paused_at_ns=20_000_000 (time_epoch=2)', async () => {
      const rig = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: 0, paused_at_ns: 0, time_epoch: 1 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );

      let resolved = false;
      const step = rig.front.time.step(10);
      step.then(
        () => {
          resolved = true;
        },
        () => undefined,
      );
      const req = rig.http.expectOne('api/time');
      const body = req.request.body as { command: string; id?: number };
      req.flush({
        run_id: '1',
        command: body,
        decision: {
          accepted: true,
          command: 'step',
          id: body.id ?? 1,
          seq: 60,
          reason: null,
          message: null,
          at_ms: 10,
          ms: 10,
          time_epoch: 2,
        },
      });
      await Promise.resolve();

      await rig.deliver(
        event(commandEvent(60, 'step', body.id ?? 1, { at_ms: 10, ms: 10, time_epoch: 2 })),
        event(
          stateEvent(2, {
            paused: true,
            paused_at_ms: 20,
            paused_at_ns: 20_000_000,
            time_epoch: 2,
          }),
        ),
      );

      expect(resolved).toBe(false);
    });

    it('1.3b strict stop proof: step(10) at time_epoch=2 must NOT resolve when state arrives with new time_epoch=3', async () => {
      const rig = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: 0, paused_at_ns: 0, time_epoch: 1 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );

      let resolved = false;
      const step = rig.front.time.step(10);
      step.then(
        () => {
          resolved = true;
        },
        () => undefined,
      );
      const req = rig.http.expectOne('api/time');
      const body = req.request.body as { command: string; id?: number };
      req.flush({
        run_id: '1',
        command: body,
        decision: {
          accepted: true,
          command: 'step',
          id: body.id ?? 1,
          seq: 60,
          reason: null,
          message: null,
          at_ms: 10,
          ms: 10,
          time_epoch: 2,
        },
      });
      await Promise.resolve();

      await rig.deliver(
        event(commandEvent(60, 'step', body.id ?? 1, { at_ms: 10, ms: 10, time_epoch: 2 })),
        event(
          stateEvent(2, {
            paused: true,
            paused_at_ms: 10,
            paused_at_ns: 10_000_000,
            time_epoch: 3,
          }),
        ),
      );

      expect(resolved).toBe(false);
    });

    it('1.3c strict stop proof: step(10) at time_epoch=2 must NOT resolve when state carries stale old time_epoch=1', async () => {
      const rig = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: 0, paused_at_ns: 0, time_epoch: 1 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );

      let resolved = false;
      const step = rig.front.time.step(10);
      step.then(
        () => {
          resolved = true;
        },
        () => undefined,
      );
      const req = rig.http.expectOne('api/time');
      const body = req.request.body as { command: string; id?: number };
      req.flush({
        run_id: '1',
        command: body,
        decision: {
          accepted: true,
          command: 'step',
          id: body.id ?? 1,
          seq: 60,
          reason: null,
          message: null,
          at_ms: 10,
          ms: 10,
          time_epoch: 2,
        },
      });
      await Promise.resolve();

      await rig.deliver(
        event(commandEvent(60, 'step', body.id ?? 1, { at_ms: 10, ms: 10, time_epoch: 2 })),
        event(
          stateEvent(2, {
            paused: true,
            paused_at_ms: 10,
            paused_at_ns: 10_000_000,
            time_epoch: 1,
          }),
        ),
      );

      expect(resolved).toBe(false);
    });

    it('1.4 always sends POST /api/time for explicit pause() even when client already sees paused === true', async () => {
      const rig = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: 0, paused_at_ns: 0, time_epoch: 1 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );

      const pause = rig.front.time.pause();
      pause.catch(() => undefined);

      const req = rig.http.expectOne('api/time');
      const body = req.request.body as { command: string; id?: number };
      expect(body).toMatchObject({ command: 'pause', run_id: '1', instance: 'x', wait: true });

      req.flush({
        run_id: '1',
        command: body,
        decision: {
          accepted: true,
          command: 'pause',
          id: body.id ?? 1,
          seq: 60,
          reason: null,
          message: null,
          time_epoch: 2,
        },
      });
      await rig.deliver(
        event(
          stateEvent(2, {
            paused: true,
            paused_at_ms: 0,
            paused_at_ns: 0,
            time_epoch: 2,
          }),
        ),
      );
      await expect(pause).resolves.toBeUndefined();
    });

    it('1.5a pause() waits for WS state transition instead of resolving on command event alone', async () => {
      const rig = await running(
        stateEvent(1, { paused: false, paused_at_ms: null, paused_at_ns: null, time_epoch: 1 }),
      );

      let pauseResolved = false;
      const pause = rig.front.time.pause();
      pause.then(
        () => {
          pauseResolved = true;
        },
        () => undefined,
      );
      const req = rig.http.expectOne('api/time');
      const body = req.request.body as { command: string; id?: number };

      req.flush({
        run_id: '1',
        command: body,
        decision: {
          accepted: true,
          command: 'pause',
          id: body.id ?? 1,
          seq: 60,
          reason: null,
          message: null,
          time_epoch: 2,
        },
      });
      await rig.deliver(
        event(commandEvent(60, 'pause', body.id ?? 1, { accepted: true, time_epoch: 2 })),
      );
      expect(pauseResolved).toBe(false);

      await rig.deliver(
        event(
          stateEvent(2, {
            paused: true,
            paused_at_ms: 500,
            paused_at_ns: 500_000_000,
            time_epoch: 2,
          }),
        ),
      );
      await expect(pause).resolves.toBeUndefined();
      expect(pauseResolved).toBe(true);
    });

    it('1.5b resume() waits for WS state transition and rejects unknown when state.time_epoch > E_cmd supersedes it', async () => {
      const rig = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: 100, paused_at_ns: 100_000_000, time_epoch: 1 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );

      let resumeResolved = false;
      const resume = rig.front.time.resume();
      resume.then(
        () => {
          resumeResolved = true;
        },
        () => undefined,
      );
      const req = rig.http.expectOne('api/time');
      const body = req.request.body as { command: string; id?: number };

      req.flush({
        run_id: '1',
        command: body,
        decision: {
          accepted: true,
          command: 'resume',
          id: body.id ?? 1,
          seq: 60,
          reason: null,
          message: null,
          time_epoch: 2,
        },
      });
      await rig.deliver(
        event(commandEvent(60, 'resume', body.id ?? 1, { accepted: true, time_epoch: 2 })),
      );
      expect(resumeResolved).toBe(false);

      await rig.deliver(
        event(
          stateEvent(2, {
            paused: true,
            paused_at_ms: 120,
            paused_at_ns: 120_000_000,
            time_epoch: 3,
          }),
        ),
      );
      expect(resumeResolved).toBe(false);
      await expect(resume).rejects.toMatchObject({ outcome: 'unknown' });
    });
  });

  describe('2. R3 / L1 / L2 (Lifetime, Pre-send spy, Error classification)', () => {
    it('2.1a pre-send spy: stop() waiting on in-flight start() makes 0 physical api/stop-session sends after close() when gate releases', async () => {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      let stopSends = 0;
      const spiedTransport: HttpTransport = (req, done) => {
        if (req.path === 'api/stop-session') stopSends += 1;
        http.transport(req, done);
      };

      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: spiedTransport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectPromise;
      const socket = fake.last();
      socket.open();
      track({
        front,
        http,
        socket,
        deliver: async (...messages) => {
          for (const m of messages) socket.send(m);
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        },
        timeBody: () => http.expectOne('api/time').request.body as { command: string; id: number },
        turn: async () => {
          await vi.advanceTimersByTimeAsync(0);
        },
      });

      socket.send(helloMsg({ stream_seq: 1, allowed: serverAllowed(1, startOk, notRunning) }));
      socket.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      const start = front.run.start({}, { file: 'sim.yaml' });
      start.catch(() => undefined);
      // PR4a: untargeted stop() during unobserved start rejects starting/refused immediately (0 reservation, 0 sends).
      const stop = front.run.stop();
      await expect(stop).rejects.toMatchObject({ code: 'starting', outcome: 'refused' });
      expect(stopSends).toBe(0);

      front.close();
      await expect(start).rejects.toMatchObject({ code: 'closed', outcome: 'unknown' });

      http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await Promise.resolve();
      await Promise.resolve();
      expect(stopSends).toBe(0);
    });

    it('2.1b pre-send spy: time.step() queued during connecting makes 0 physical api/time sends if target switches before sync', async () => {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      let timeSends = 0;
      const spiedTransport: HttpTransport = (req, done) => {
        if (req.path === 'api/time') timeSends += 1;
        http.transport(req, done);
      };

      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: spiedTransport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectPromise;
      const socket = fake.last();
      socket.open();
      track({
        front,
        http,
        socket,
        deliver: async (...messages) => {
          for (const m of messages) socket.send(m);
          await vi.advanceTimersByTimeAsync(BATCH_MS);
        },
        timeBody: () => http.expectOne('api/time').request.body as { command: string; id: number },
        turn: async () => {
          await vi.advanceTimersByTimeAsync(0);
        },
      });

      // Deliver hello for Run 1 without synced yet -> status.link === 'connecting'
      socket.send(
        helloMsg({
          stream_seq: 1,
          session: summary({}, '1'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
      socket.send({
        type: 'event',
        stream_seq: 2,
        run_id: '1',
        event: {
          ...stateEvent(
            1,
            { paused: true, paused_at_ms: 0, paused_at_ns: 0, time_epoch: 1 },
            { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
          ),
          seq: 1,
        },
      });
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      expect(front.status.get().link).toBe('connecting');

      const step = front.time.step(10);
      step.catch(() => undefined);
      expect(timeSends).toBe(0);

      // Target switches to Run 2 as sync completes
      socket.send({ type: 'session', stream_seq: 3, session: summary({}, '2') });
      socket.send({
        type: 'event',
        stream_seq: 4,
        run_id: '2',
        event: {
          ...stateEvent(
            1,
            { paused: true, paused_at_ms: 0, paused_at_ns: 0, time_epoch: 1 },
            { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
          ),
          seq: 1,
        },
      });
      socket.send({ type: 'synced', stream_seq: 5, run_id: '2', last_seq: 1 });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      expect(timeSends).toBe(0);
      await expect(step).rejects.toMatchObject({ code: 'session-changed', outcome: 'refused' });
    });

    it('2.2 classifies HTTP 409 detail.mutated=true and HTTP 500/504 as outcome: unknown in actionError()', async () => {
      const err409Mutated = actionError(
        HttpError.from(409, 'Conflict', {
          error: {
            code: 'epoch-mismatch',
            message: 'epoch changed after mutation',
            detail: { mutated: true },
          },
        }),
      );
      expect(err409Mutated).toMatchObject({ code: 'epoch-mismatch', outcome: 'unknown' });

      const err500 = actionError(
        HttpError.from(500, 'Internal Server Error', {
          error: { code: 'internal', message: 'unexpected error' },
        }),
      );
      expect(err500).toMatchObject({ code: 'internal', outcome: 'unknown' });

      const err504 = actionError(new HttpError(504, 'Gateway Timeout', null));
      expect(err504).toMatchObject({ code: 'http-504', outcome: 'unknown' });

      const rig = await running(
        stateEvent(
          1,
          { paused: true, paused_at_ms: 0, paused_at_ns: 0, time_epoch: 1 },
          { pause: ok, resume: ok, step: { ...ok, min_ms: 1, max_ms: 5000 } },
        ),
      );
      const step = rig.front.time.step(10);
      step.catch(() => undefined);
      rig.http.expectOne('api/time').flush(
        {
          error: {
            code: 'epoch-mismatch',
            message: 'mutated before conflict',
            detail: { mutated: true },
          },
        },
        { status: 409, statusText: 'Conflict' },
      );
      await expect(step).rejects.toMatchObject({ code: 'epoch-mismatch', outcome: 'unknown' });
    });

    it('2.3 wraps aborted AbortSignal on check() as ActionError(aborted, ..., refused) instead of raw DOMException', async () => {
      const rig = await running();

      // 1) Pre-aborted signal
      const preAc = new AbortController();
      preAc.abort();
      let preCaught: unknown;
      try {
        await rig.front.check({}, { file: 'sim.yaml', signal: preAc.signal });
      } catch (err) {
        preCaught = err;
      }
      expect(preCaught).toBeInstanceOf(ActionError);
      expect(preCaught).toMatchObject({ code: 'aborted', outcome: 'refused' });

      // 2) Signal aborted while queued behind an active check
      const check1 = rig.front.check({ variant: 'a' }, { file: 'sim.yaml' });
      const queuedAc = new AbortController();
      const check2 = rig.front.check(
        { variant: 'b' },
        { file: 'sim.yaml', signal: queuedAc.signal },
      );
      check2.catch(() => undefined);
      queuedAc.abort();
      rig.http.expectOne('api/check').flush({
        check: {
          vehicle_sil_check: 2,
          file: 'sim.yaml',
          result: 'passed',
          errors: 0,
          warnings: 0,
          notes: 0,
          stop_at_ms: null,
          participants: [],
          networks: [],
          findings: [],
          scenario: null,
        },
      });
      await check1;

      let queuedCaught: unknown;
      try {
        await check2;
      } catch (err) {
        queuedCaught = err;
      }
      expect(queuedCaught).toBeInstanceOf(ActionError);
      expect(queuedCaught).toMatchObject({ code: 'aborted', outcome: 'refused' });
    });

    it('2.4 ignores foreign-source or mismatched-command event(command) even when id matches', async () => {
      const rig = await running(
        stateEvent(1, { paused: false, paused_at_ms: null, paused_at_ns: null, time_epoch: 1 }),
      );

      let pauseResolved = false;
      const pause = rig.front.time.pause();
      pause.then(
        () => {
          pauseResolved = true;
        },
        () => undefined,
      );
      const pauseBody = rig.timeBody();

      // Foreign control_server command with the exact same numeric id
      await rig.deliver(
        event(
          commandEvent(60, 'pause', pauseBody.id, {
            source: 'control_server',
            accepted: true,
            time_epoch: 2,
          }),
        ),
      );
      expect(pauseResolved).toBe(false);

      // Also test same-source colliding tab command with different command name
      await rig.deliver(
        event(
          commandEvent(61, 'resume', pauseBody.id, {
            source: 'stdin',
            accepted: true,
            time_epoch: 2,
          }),
        ),
      );
      expect(pauseResolved).toBe(false);
    });

    it('2.5 same-batch Run A result + Run B session and late HTTP Ack for Run A never overwrite current Run B', async () => {
      const rig = await open();
      await rig.deliver(helloMsg({ allowed: serverAllowed(1, startOk, notRunning) }), {
        type: 'synced',
        run_id: null,
        last_seq: null,
      });

      const startA = rig.front.run.start({}, { file: 'sim.yaml' });
      startA.catch(() => undefined);

      // Same-batch Run A session + result followed immediately by Run B session + state
      await rig.deliver(
        { type: 'session', session: summary({}, '1') },
        event(
          {
            event: 'result',
            t_ms: 10,
            result: {
              version: 1,
              event: 'result',
              result: 'completed',
              end: 'completed',
              ok: true,
              message: 'Run A done',
              scenario: null,
            },
          },
          '1',
        ),
        { type: 'session', session: summary({}, '2') },
        event(stateEvent(1), '2'),
        { type: 'synced', run_id: '2', last_seq: 20 },
      );

      expect(rig.front.status.get()).toMatchObject({
        run: 'running',
        run_id: '2',
        result: null,
      });

      // Late HTTP Ack for Run A arrives after Run B is already active
      rig.http.expectOne('api/run').flush({ instance: 'x', run_id: '1' });
      await startA;

      expect(rig.front.status.get()).toMatchObject({
        run: 'running',
        run_id: '2',
        result: null,
      });
      expect(getLowClient(rig.front).session.currentTarget()).toEqual({
        run_id: '2',
        instance: 'x',
      });
    });
  });

  describe('3. Watch / F / L2 (ID check order, stale/waiting, 3,000 keys, 1,000 run switches)', () => {
    it('3.1 rejects obsolete and unknown watch_id values frames before updating valuesSimMs, readings, or histories', async () => {
      const rig = await open();
      await rig.deliver(
        makeVarHello({
          ...makeVarSession('1'),
          variables: makeVariablesSummary([
            {
              name: 'Engine',
              connected: true,
              variables: [makeVarDef('rpm'), makeVarDef('temp')],
            },
          ]),
        }),
        makeStateEventMsg(stateEvent(1)),
        { type: 'synced', run_id: '1', last_seq: null },
      );

      const w1 = getLowClient(rig.front).variables.watch([{ peer: 'Engine', name: 'rpm' }], {
        history: 10,
      });
      await rig.turn();

      await rig.deliver(
        makeValuesMsg(1, 100, false, { Engine: { sample_ms: 100, values: { rpm: 1200 } } }),
      );
      expect(rig.front.clock.get().sim_ms).toBe(100);
      expect(w1.value({ peer: 'Engine', name: 'rpm' })?.value).toBe(1200);
      expect(w1.history({ peer: 'Engine', name: 'rpm' })).toEqual([{ sampleMs: 100, value: 1200 }]);

      // Rotate watch_id from 1 to 2 by subscribing to a second variable
      const w2 = getLowClient(rig.front).variables.watch([{ peer: 'Engine', name: 'temp' }]);
      await rig.turn();

      // Deliver obsolete (watch_id=1) and completely unknown (watch_id=999) values frames
      await rig.deliver(
        makeValuesMsg(1, 900, false, { Engine: { sample_ms: 900, values: { rpm: 8888 } } }),
        makeValuesMsg(999, 950, false, { Engine: { sample_ms: 950, values: { rpm: 9999 } } }),
      );

      expect(rig.front.clock.get().sim_ms).toBe(100);
      expect(w1.value({ peer: 'Engine', name: 'rpm' })?.value).toBe(1200);
      expect(w1.history({ peer: 'Engine', name: 'rpm' })).toEqual([{ sampleMs: 100, value: 1200 }]);

      w1.close();
      w2.close();
    });

    it('3.2 stop point advance P1 -> P2 transitions cached P1 reading to stale until live frame matching (paused_at_ns, time_epoch, holding) arrives', async () => {
      const rig = await open();
      await rig.deliver(
        makeVarHello({
          ...makeVarSession('1'),
          variables: makeVariablesSummary([
            { name: 'Engine', connected: true, variables: [makeVarDef('rpm')] },
          ]),
        }),
        makeStateEventMsg(
          stateEvent(1, {
            paused: true,
            paused_at_ms: 100,
            paused_at_ns: 100_000_000,
            time_epoch: 1,
            holding: false,
          }),
        ),
        { type: 'synced', run_id: '1', last_seq: null },
      );

      const rpm = rig.front.variable('Engine.rpm');
      const unsub = rpm.subscribe(() => undefined);
      await rig.turn();

      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 100,
        sim_ns: 100_000_000,
        time_epoch: 1,
        paused: true,
        holding: false,
        peers: { Engine: { sample_ms: 100, sample_ns: 100_000_000, values: { rpm: 1500 } } },
      });
      expect(rpm.get().condition.kind).toBe('paused');
      expect(rpm.get().stale).toBe(false);

      // Advance stop point P1 (100ms, epoch 1) -> P2 (200ms, epoch 2) without a P2 values frame yet
      await rig.deliver(
        makeStateEventMsg(
          stateEvent(2, {
            paused: true,
            paused_at_ms: 200,
            paused_at_ns: 200_000_000,
            time_epoch: 2,
            holding: false,
          }),
        ),
      );
      expect(rpm.get().stale).toBe(true);
      expect(rpm.get().condition.kind).toBe('stale');

      // Matching live frame for P2 clears stale back to paused
      await rig.deliver({
        type: 'values',
        watch_id: 1,
        run_id: '1',
        sim_ms: 200,
        sim_ns: 200_000_000,
        time_epoch: 2,
        paused: true,
        holding: false,
        peers: { Engine: { sample_ms: 200, sample_ns: 200_000_000, values: { rpm: 1600 } } },
      });
      expect(rpm.get().stale).toBe(false);
      expect(rpm.get().condition.kind).toBe('paused');
      expect(rpm.get().value).toBe(1600);

      unsub();
    });

    it('3.3a front.variable(ref) does not retain unsubscribed variables unboundedly across 1,000 run switches', async () => {
      const gc = getNodeGc();
      const rig = await running();

      // Create an unsubscribed FrontVariable without retaining a strong reference
      const ref0 = new WeakRef((() => rig.front.variable('Engine.ephemeral_0'))());

      const live = rig.front.variable('Engine.rpm');
      const unsub = live.subscribe(() => undefined);
      await rig.turn();

      for (let r = 2; r <= 1001; r++) {
        rig.socket.send({
          type: 'session',
          stream_seq: r + 100,
          session: summary({}, String(r)),
        });
        rig.front.variable(`Engine.ephemeral_${r}`).get();
      }
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      gc();
      expect(ref0.deref()).toBeUndefined();
      unsub();
    });

    it('3.3b 3,000-key single-key subscribe/unsubscribe scales O(1) per key (300 vs 3,000 ratio)', async () => {
      vi.useRealTimers();
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const connectPromise = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: false,
        http: http.transport,
        socket: fake.factory,
        answerTimeoutMs: ANSWER_MS,
        onError: (error) => {
          throw error;
        },
      });
      http.expectOne('api/app').flush(app());
      const front = await connectPromise;
      const socket = fake.last();
      socket.open();
      track({
        front,
        http,
        socket,
        deliver: async () => undefined,
        timeBody: () => ({ command: '', id: 0 }),
        turn: async () => undefined,
      });

      const varDefs = Array.from({ length: 3000 }, (_, i) => makeVarDef(`k_${i}`));
      socket.send(
        makeVarHello(
          {
            ...makeVarSession('1'),
            variables: makeVariablesSummary([
              { name: 'Engine', connected: true, variables: varDefs },
            ]),
          },
          { stream_seq: 1 },
        ),
      );
      socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: null });
      await new Promise((r) => setTimeout(r, BATCH_MS + 10));

      const measureBatch = (n: number, offset: number): number => {
        const unsubs: (() => void)[] = new Array(n);
        const t0 = performance.now();
        for (let i = 0; i < n; i++) {
          unsubs[i] = front.variable(`Engine.k_${(offset + i) % 3000}`).subscribe(() => undefined);
        }
        for (let i = 0; i < n; i++) {
          unsubs[i]!();
        }
        return performance.now() - t0;
      };

      // Warm up JIT
      measureBatch(100, 0);

      let elapsed300 = 0;
      for (let rep = 0; rep < 5; rep++) {
        elapsed300 += measureBatch(300, rep * 300);
      }
      const perKey300 = elapsed300 / (5 * 300);
      const perKey3000 = measureBatch(3000, 0) / 3000;

      // O(1) scaling keeps per-key cost within a small constant factor; O(N^2) blows up by ~10x
      expect(perKey3000 / perKey300).toBeLessThan(3);
    });
  });

  describe('4. Protocol 20 bigint fields & CAN REST max-2 concurrency', () => {
    it('4.1a preserves exact 2^53 + 1 precision (9007199254740993n) for at_ns in HTTP JSON parsing', async () => {
      const payload = JSON.stringify({
        retention: makeCanRetentionFixture(0),
        networks: ['CAN1'],
        items: [
          {
            seq: 1,
            at_ns: '__AT_NS__',
            at_ms: 9007199.254741,
            network: 'CAN1',
            id: 291,
            id_hex: '0x123',
            extended: false,
            dlc: 0,
            data: '',
            rtr: false,
            fd: false,
            j1939: null,
          },
        ],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      }).replace('"__AT_NS__"', '9007199254740993');

      const mockFetch = (async () =>
        new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch;

      const client = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: fetchTransport({ baseUrl: 'http://127.0.0.1:1/', fetch: mockFetch }),
      });

      const resp = await client.queryCanFrames('1');
      expect<unknown>(resp.items[0]?.at_ns).toBe(9007199254740993n);
    });

    it('4.1b preserves exact 2^53 + 1 precision (9007199254740993n) for paused_at_ns / sim_ns in WS JSON parsing', async () => {
      const rig = await open();
      const rawBatches: unknown[] = [];
      getLowClient(rig.front).connection.onBatch((b) => rawBatches.push(...b));

      await rig.deliver(
        makeVarHello({
          ...makeVarSession('1'),
          variables: makeVariablesSummary([
            { name: 'Engine', connected: true, variables: [makeVarDef('rpm')] },
          ]),
        }),
        { type: 'synced', run_id: '1', last_seq: null },
      );

      const unsub = rig.front.variable('Engine.rpm').subscribe(() => undefined);
      await rig.turn();

      const stateText =
        '{"type":"event","stream_seq":50,"run_id":"1","event":{"event":"state","seq":50,"t_ms":50,"rev":2,"phase":"running","paused":true,"paused_at_ms":9007199,"paused_at_ns":9007199254740993,"time_epoch":2,"holding":false,"speed":1,"pacing":"on-time","stop":{"requests":0,"by":null},"scenario":false,"allowed":{},"outside":[]}}';
      const valuesText =
        '{"type":"values","watch_id":1,"run_id":"1","sim_ms":9007199,"sim_ns":9007199254740993,"time_epoch":2,"paused":true,"peers":{"Engine":{"sample_ms":9007199,"sample_ns":9007199254740993,"values":{"rpm":100}}}}';

      rig.socket.sendText(stateText);
      rig.socket.sendText(valuesText);
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      const stateBatchMsg = rawBatches.find(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string }).type === 'event' &&
          (m as { event?: { event?: string } }).event?.event === 'state',
      );
      const valuesBatchMsg = rawBatches.find(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'values',
      );

      const parsedState = readServerMessage(stateBatchMsg);
      const parsedValues = readServerMessage(valuesBatchMsg);
      expect(parsedState?.type).toBe('event');
      if (parsedState?.type === 'event' && parsedState.event.event === 'state') {
        expect(parsedState.event.paused_at_ns).toBe(9007199254740993n);
      }
      expect(parsedValues?.type).toBe('values');
      if (parsedValues?.type === 'values') {
        expect(parsedValues.sim_ns).toBe(9007199254740993n);
      }

      unsub();
    });

    it('4.2 aborts oldest in-flight CAN REST request when 3rd concurrent request starts (max-2 concurrency)', async () => {
      const inFlight: {
        request: HttpRequest;
        done: Parameters<HttpTransport>[1];
        settled: boolean;
      }[] = [];

      const transport: HttpTransport = (request, done) => {
        const entry = { request, done, settled: false };
        inFlight.push(entry);
        const onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          done({ ok: false, error: new HttpError(0, 'aborted', null) });
        };
        if (request.signal?.aborted) {
          onAbort();
          return;
        }
        request.signal?.addEventListener('abort', onAbort, { once: true });
      };

      const client = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        http: transport,
      });

      const p1 = client.getCanSummary('1');
      p1.catch(() => undefined);
      const p2 = client.getCanBuckets('1');
      p2.catch(() => undefined);
      const p3 = client.queryCanFrames('1');
      p3.catch(() => undefined);

      const activeCount = inFlight.filter((e) => !e.settled).length;
      expect(activeCount).toBeLessThanOrEqual(2);
      expect(inFlight[0]?.request.signal?.aborted).toBe(true);
      await expect(p1).rejects.toThrow();

      // Complete remaining 2 requests cleanly
      inFlight[1]!.settled = true;
      inFlight[1]!.done({
        ok: true,
        body: {
          retention: makeCanRetentionFixture(0),
          from_ns: 0,
          to_ns: 1000,
          from_ms: 0,
          to_ms: 1,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        },
      });
      inFlight[2]!.settled = true;
      inFlight[2]!.done({
        ok: true,
        body: {
          retention: makeCanRetentionFixture(0),
          networks: [],
          items: [],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        },
      });

      await expect(p2).resolves.toBeDefined();
      await expect(p3).resolves.toBeDefined();
    });
  });
});
