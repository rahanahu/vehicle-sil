import { BATCH_MS } from './connection';
import { connect, createFront, until, watch } from './front';
import { ActionError } from './front-types';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { httpExamples } from './testing/protocol-examples';
import {
  ANSWER_MS,
  alreadyRunning,
  commandEvent,
  defaultRuntime,
  notRunning,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  timeEvent,
  useFrontHarness,
} from './testing/front-harness';

describe('the front door: connect, watch, until, and initial sync', () => {
  const { event, open, running } = useFrontHarness();

  it('createFront makes the front at once, without connecting or asking the server', () => {
    const http = new FakeHttp();
    const fake = new FakeWebSockets();
    const front = createFront({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      http: http.transport,
      socket: fake.factory,
    });
    try {
      expect(http.requests).toHaveLength(0);
      expect(fake.sockets).toHaveLength(0);
      // Before the app answered, a start without a file cannot be sent
      expect(front.controls.get().start.ok).toBe(false);
      front.low.connect();
      expect(fake.sockets).toHaveLength(1);
    } finally {
      front.close();
    }
  });

  describe('watch and until', () => {
    it('calls now and on each change, for one source or several, and stops', async () => {
      const rig = await running();
      const seen: string[] = [];
      const stop = watch([rig.front.status, rig.front.clock], (status, clock) =>
        seen.push(`${status.run}@${clock.sim_ms}`),
      );
      expect(seen).toEqual(['running@500']);
      await rig.deliver(event(timeEvent(31, 600)));
      expect(seen.at(-1)).toBe('running@600');
      stop();
      const count = seen.length;
      await rig.deliver(event(timeEvent(32, 700)));
      expect(seen).toHaveLength(count);
    });

    it('resolves with the first value that holds, and rejects on a time-out and on an abort', async () => {
      const rig = await running();
      expect(await until(rig.front.status, (s) => s.run === 'running')).toMatchObject({
        run: 'running',
      });
      const waiting = until(rig.front.status, (s) => s.run === 'ended', { timeoutMs: 500 }).catch(
        (e: unknown) => e as ActionError,
      );
      await vi.advanceTimersByTimeAsync(500);
      const timedOut = await waiting;
      expect(timedOut).toBeInstanceOf(ActionError);
      expect(timedOut).toMatchObject({ code: 'timeout', outcome: 'unknown' });
      expect((timedOut as ActionError).message).toContain('last observed:');
      expect((timedOut as ActionError).message).toContain('"run":"running"');

      // Also verify primitive, updated, nullish, and circular values in timeout messages.
      let listener: ((v: unknown) => void) | undefined;
      let current: unknown = 10;
      const customSource = {
        get: () => current,
        subscribe: (fn: (v: unknown) => void) => {
          listener = fn;
          return () => {
            listener = undefined;
          };
        },
      };
      const numTimeout = until(customSource, () => false, { timeoutMs: 100 }).catch(
        (e: unknown) => e as ActionError,
      );
      current = 42;
      listener?.(42);
      await vi.advanceTimersByTimeAsync(100);
      expect(((await numTimeout) as ActionError).message).toContain('last observed: 42');

      const circular: Record<string, unknown> = { name: 'loop' };
      circular['self'] = circular;
      current = circular;
      const circTimeout = until(customSource, () => false, { timeoutMs: 100 }).catch(
        (e: unknown) => e as ActionError,
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(((await circTimeout) as ActionError).message).toContain('[Circular]');

      current = undefined;
      const undefTimeout = until(customSource, () => false, { timeoutMs: 100 }).catch(
        (e: unknown) => e as ActionError,
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(((await undefTimeout) as ActionError).message).toContain('last observed: undefined');

      // Edge cases: null-prototype / throwing getters / throwing toJSON+toString / throwing Error.message must reject cleanly.
      for (const bad of [
        {
          toJSON() {
            throw new Error('toJSON boom');
          },
          toString() {
            throw new Error('toString boom');
          },
        },
        Object.create(null, {
          x: {
            enumerable: true,
            get() {
              throw new Error('getter boom');
            },
          },
        }),
        {
          toJSON() {
            throw new Error('toJSON boom');
          },
          [Symbol.toPrimitive]() {
            throw new Error('toPrimitive boom');
          },
        },
        Object.defineProperty(new Error('orig'), 'message', {
          get() {
            throw new Error('message getter boom');
          },
        }),
      ]) {
        current = bad;
        const badTimeout = until(customSource, () => false, { timeoutMs: 100 }).catch(
          (e: unknown) => e as ActionError,
        );
        await vi.advanceTimersByTimeAsync(100);
        const err = await badTimeout;
        expect(err).toBeInstanceOf(ActionError);
        expect(err).toMatchObject({ code: 'timeout', outcome: 'unknown' });
        expect((err as ActionError).message).toContain('last observed:');
      }
      const controller = new AbortController();
      const aborted = until(rig.front.status, (s) => s.run === 'ended', {
        signal: controller.signal,
      }).catch((e: unknown) => e as ActionError);
      controller.abort();
      expect(await aborted).toMatchObject({ code: 'aborted' });
    });
  });

  describe('connect', () => {
    it('refuses to connect without options outside a page the server served, and does not remember it', async () => {
      const first = connect();
      await expect(first).rejects.toMatchObject({ code: 'no-token' });
      await expect(connect()).rejects.toMatchObject({ code: 'no-token' });
    });

    it('does not remember a failed connection with options either, and closes what it opened', async () => {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const attempt = connect({
        baseUrl: 'http://127.0.0.1:1/',
        token: 't',
        http: http.transport,
        socket: fake.factory,
      });
      http
        .expectOne('api/app')
        .flush(
          { error: { code: 'unauthorized', message: 'no', detail: null } },
          { status: 401, statusText: 'Unauthorized' },
        );
      await expect(attempt).rejects.toBeDefined();
      expect(fake.sockets.at(-1)?.closedByClient).toBe(true);
    });

    it('connects with options without a token (for --no-auth servers)', async () => {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const app = (await httpExamples()).find((e) => e.name === 'app')?.response;
      const attempt = connect({
        baseUrl: 'http://127.0.0.1:1/',
        http: http.transport,
        socket: fake.factory,
      });
      http.expectOne('api/app').flush(app);
      const front = await attempt;
      expect(fake.sockets).toHaveLength(1);
      fake.last().open();
      expect(fake.last().greeting).toEqual([{ type: 'auth', token: '' }]);
      front.close();
    });
  });

  describe('initial WebSocket sync wait and camelCase options', () => {
    it('awaits initial WS sync on stop(), forceStop(), time.*(), and variable.write() without 100 ms batching delay', async () => {
      const rig = await open();
      expect(rig.front.status.get().link).toBe('connecting');

      // Call stop() immediately after connect() while link === 'connecting'
      const stopPromise = rig.front.run.stop();
      rig.http.expectNone('api/stop-session');

      // Push hello + synced without advancing fake timers by BATCH_MS: immediate microtask flush!
      rig.socket.send({
        type: 'hello',
        stream_seq: 1,
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'inst-1',
        runtime: defaultRuntime,
        session: summary({}, '42'),
        allowed: serverAllowed(1, alreadyRunning),
        replay: null,
      });
      rig.socket.send({ ...event(stateEvent(1), '42'), stream_seq: 2 });
      rig.socket.send({ type: 'synced', stream_seq: 3, run_id: '42', last_seq: 11 });
      await Promise.resolve();
      await Promise.resolve();

      expect(rig.front.status.get().link).toBe('online');
      const stopReq = rig.http.expectOne('api/stop-session');
      expect(stopReq.request.body).toEqual({ force: false, run_id: '42', instance: 'inst-1' });
      stopReq.flush({ instance: 'inst-1', run_id: '42' });
      await expect(stopPromise).resolves.toBeUndefined();

      // Second client: forceStop() and time.pause() while link === 'connecting'
      const rig2 = await open();
      const pausePromise = rig2.front.time.pause();
      const forcePromise = rig2.front.run.forceStop();
      rig2.http.expectNone('api/time');
      rig2.http.expectNone('api/stop-session');

      rig2.socket.send({
        type: 'hello',
        stream_seq: 1,
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'inst-1',
        runtime: defaultRuntime,
        session: summary({}, '42'),
        allowed: serverAllowed(2, alreadyRunning),
        replay: null,
      });
      rig2.socket.send({ ...event(stateEvent(2), '42'), stream_seq: 2 });
      rig2.socket.send({ type: 'synced', stream_seq: 3, run_id: '42', last_seq: 12 });
      await Promise.resolve();
      await Promise.resolve();

      const timeReq = rig2.http.expectOne('api/time');
      const cmdId = (timeReq.request.body as { id: number }).id;
      expect(timeReq.request.body).toMatchObject({
        command: 'pause',
        run_id: '42',
        instance: 'inst-1',
      });
      timeReq.flush({ run_id: '42', command: { command: 'pause' } });
      // Command event also flushes on microtask without waiting BATCH_MS!
      rig2.socket.send({ ...event(commandEvent(70, 'pause', cmdId), '42'), stream_seq: 4 });
      await expect(pausePromise).resolves.toBeUndefined();

      const forceReq = rig2.http.expectOne('api/stop-session');
      expect(forceReq.request.body).toEqual({ force: true, run_id: '42', instance: 'inst-1' });
      forceReq.flush({ instance: 'inst-1', run_id: '42' });
      await expect(forcePromise).resolves.toBeUndefined();

      // Third client: variable.write() while link === 'connecting' + immediate operation flush
      const rig3 = await open();
      const writePromise = rig3.front.variable('Engine.engine.offset').write(25);
      rig3.http.expectNone('api/write');
      rig3.socket.send({
        type: 'hello',
        stream_seq: 1,
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'inst-1',
        runtime: defaultRuntime,
        session: {
          ...summary({}, '42'),
          variables: {
            state: 'ready',
            reason: null,
            peers: [
              {
                name: 'Engine',
                connected: true,
                variables: [
                  {
                    name: 'engine.offset',
                    type: 'real',
                    role: 'input',
                    writable: true,
                    availability: 'active',
                    unit: 'rpm',
                    min: null,
                    max: null,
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
          },
        },
        allowed: serverAllowed(3, alreadyRunning),
        replay: null,
      });
      rig3.socket.send({ ...event(stateEvent(3), '42'), stream_seq: 2 });
      rig3.socket.send({ type: 'synced', stream_seq: 3, run_id: '42', last_seq: 13 });
      await Promise.resolve();
      await Promise.resolve();

      const writeReq = rig3.http.expectOne('api/write');
      expect(writeReq.request.body).toEqual({
        run_id: '42',
        instance: 'inst-1',
        writes: { Engine: { 'engine.offset': 25 } },
      });
      writeReq.flush({ run_id: '42', operation: 9 });
      rig3.socket.send({
        type: 'operation',
        stream_seq: 4,
        run_id: '42',
        seq: 9,
        state: 'applied',
        done: true,
        peers: { Engine: { state: 'applied', applied_at_ms: 100, late: false, reason: null } },
      });
      await expect(writePromise).resolves.toEqual({
        session: '42',
        seq: 9,
        peer: 'Engine',
        name: 'engine.offset',
        value: 25,
        appliedAtMs: 100,
        late: false,
      });
    });

    it('rejects stop() and forceStop() with ActionError(not-running, refused) when no run is active after sync', async () => {
      // 1. Server has had no run yet (session: null)
      const rig = await open();
      const stopWhileConnecting = rig.front.run.stop().catch((e: unknown) => e as ActionError);
      rig.socket.send({
        type: 'hello',
        stream_seq: 1,
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'x',
        runtime: defaultRuntime,
        session: null,
        allowed: serverAllowed(1, startOk, notRunning, notRunning),
        replay: null,
      });
      rig.socket.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      const err1 = await stopWhileConnecting;
      expect(err1).toBeInstanceOf(ActionError);
      expect(err1).toMatchObject({ code: 'not-running', outcome: 'refused' });
      rig.http.expectNone('api/stop-session');

      // Calling stop() or forceStop() again once already online with no run also rejects with not-running
      await expect(rig.front.run.stop()).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });
      await expect(rig.front.run.forceStop()).rejects.toMatchObject({
        code: 'not-running',
        outcome: 'refused',
      });

      // 2. Previous run has already ended (session.state === 'ended', launcher not running)
      const rigEnded = await open();
      const stopEnded = rigEnded.front.run.stop().catch((e: unknown) => e as ActionError);
      rigEnded.socket.send({
        type: 'hello',
        stream_seq: 1,
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'x',
        runtime: defaultRuntime,
        session: summary({
          state: 'ended',
          launcher: {
            mode: 'direct',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
          allowed: serverAllowed(2, startOk, notRunning, notRunning),
        }),
        allowed: serverAllowed(2, startOk, notRunning, notRunning),
        replay: null,
      });
      rigEnded.socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 10 });
      expect(await stopEnded).toMatchObject({ code: 'not-running', outcome: 'refused' });
      rigEnded.http.expectNone('api/stop-session');
    });

    it('deduplicates concurrent stop() and forceStop() calls made while connecting', async () => {
      const rig = await open();
      const s1 = rig.front.run.stop();
      const s2 = rig.front.run.stop();
      expect(s1).toBe(s2);

      rig.socket.send({
        type: 'hello',
        stream_seq: 1,
        vehicle_sil_gui: 5,
        version: '0.1.0',
        instance: 'x',
        runtime: defaultRuntime,
        session: summary(),
        allowed: serverAllowed(1, alreadyRunning),
        replay: null,
      });
      rig.socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
      await Promise.resolve();
      await Promise.resolve();

      // A third stop() while api/stop-session is in flight shares the same HTTP request
      const s3 = rig.front.run.stop();
      const req = rig.http.expectOne('api/stop-session');
      req.flush({ instance: 'x', run_id: '1' });
      await expect(Promise.all([s1, s2, s3])).resolves.toEqual([undefined, undefined, undefined]);
      rig.http.expectNone('api/stop-session');
    });

    it('never hangs on initial sync timeout, WS disconnect, auth rejection, protocol mismatch, or close()', async () => {
      // 1. Initial sync timeout (socket opens, never sends synced)
      const rigTimeout = await open();
      const stopTimeout = rigTimeout.front.run.stop().catch((e: unknown) => e as ActionError);
      const timeTimeout = rigTimeout.front.time.pause().catch((e: unknown) => e as ActionError);
      await vi.advanceTimersByTimeAsync(ANSWER_MS);
      expect(await stopTimeout).toMatchObject({ code: 'timeout', outcome: 'refused' });
      expect(await timeTimeout).toMatchObject({ code: 'timeout', outcome: 'refused' });

      // 2. WS disconnect during initial sync
      const rigOffline = await open();
      const stopOffline = rigOffline.front.run.stop().catch((e: unknown) => e as ActionError);
      const forceOffline = rigOffline.front.run.forceStop().catch((e: unknown) => e as ActionError);
      const timeOffline = rigOffline.front.time.pause().catch((e: unknown) => e as ActionError);
      rigOffline.socket.fail();
      expect(await stopOffline).toMatchObject({ code: 'offline', outcome: 'refused' });
      expect(await forceOffline).toMatchObject({ code: 'offline', outcome: 'refused' });
      expect(await timeOffline).toMatchObject({ code: 'offline', outcome: 'refused' });

      // 3. Auth rejection during initial sync
      const rigRejected = await open();
      const stopRejected = rigRejected.front.run.stop().catch((e: unknown) => e as ActionError);
      const timeRejected = rigRejected.front.time.pause().catch((e: unknown) => e as ActionError);
      rigRejected.socket.send({
        type: 'error',
        run_id: null,
        code: 'unauthorized',
        message: 'bad token',
        detail: null,
      });
      expect(await stopRejected).toMatchObject({ code: 'rejected', outcome: 'refused' });
      expect(await timeRejected).toMatchObject({ code: 'rejected', outcome: 'refused' });

      // 4. Protocol version mismatch during initial sync
      const rigIncompatible = await open();
      const stopIncompatible = rigIncompatible.front.run
        .stop()
        .catch((e: unknown) => e as ActionError);
      rigIncompatible.socket.send({
        type: 'hello',
        vehicle_sil_gui: 99,
        version: '9.0.0',
        instance: 'x',
        session: null,
        replay: null,
      });
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      expect(await stopIncompatible).toMatchObject({ code: 'incompatible', outcome: 'refused' });

      // 5. close() while waiting for initial sync AND while api/stop-session is in flight
      const rigClosedPreSync = await open();
      const stopClosedPreSync = rigClosedPreSync.front.run
        .stop()
        .catch((e: unknown) => e as ActionError);
      const timeClosedPreSync = rigClosedPreSync.front.time
        .pause()
        .catch((e: unknown) => e as ActionError);
      rigClosedPreSync.front.close();
      expect(await stopClosedPreSync).toMatchObject({ code: 'closed', outcome: 'refused' });
      expect(await timeClosedPreSync).toMatchObject({ code: 'closed', outcome: 'refused' });

      const rigClosedMidHttp = await running();
      const stopClosedMidHttp = rigClosedMidHttp.front.run
        .stop()
        .catch((e: unknown) => e as ActionError);
      rigClosedMidHttp.http.expectOne('api/stop-session');
      rigClosedMidHttp.front.close();
      expect(await stopClosedMidHttp).toMatchObject({ code: 'closed', outcome: 'unknown' });
    });

    it('rejects unknown snake_case keys on connect(), createFront(), and until()', async () => {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();

      await expect(
        connect({
          base_url: 'http://127.0.0.1:1/',
          http: http.transport,
          socket: fake.factory,
        } as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      await expect(
        connect({
          baseUrl: 'http://127.0.0.1:1/',
          answer_timeout_ms: 500,
          http: http.transport,
          socket: fake.factory,
        } as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      await expect(
        connect({
          baseUrl: 'http://127.0.0.1:1/',
          on_error: () => undefined,
          http: http.transport,
          socket: fake.factory,
        } as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      expect(http.requests).toHaveLength(0);
      expect(fake.sockets).toHaveLength(0);

      expect(() =>
        createFront({
          base_url: 'http://127.0.0.1:1/',
        } as unknown as Parameters<typeof createFront>[0]),
      ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));

      const rig = await running();
      // Even when the condition already holds, unknown keys like timeout_ms are rejected
      await expect(
        until(rig.front.status, (s) => s.run === 'running', {
          timeout_ms: 500,
        } as unknown as Parameters<typeof until>[2]),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      await expect(
        until(rig.front.status, (s) => s.run === 'ended', { timeoutMs: -1 }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    });

    it('forwards case in check/start, exposes scenario case/params, and re-runs from session.intent in one call', async () => {
      const rig = await open();
      await rig.deliver(
        {
          type: 'hello',
          vehicle_sil_gui: 5,
          version: '0.7.0',
          instance: 'x',
          session: summary({
            file: 'sub/simulation.yaml',
            state: 'ended',
            launcher: {
              pid: 1,
              running: false,
              mode: 'cold',
              process_alive: false,
              exit_code: 0,
              signal: null,
              silent_s: null,
            },
            allowed: serverAllowed(4, startOk, notRunning),
            timeline_url: 'api/timeline/1',
            intent: {
              scenario: 'sub/scenarios/cases.yaml',
              case: 'full_load',
              after_scenario: 'pause',
              variant: 'hil',
              params: { target_rpm: 3000, dry_run: false },
              connect: { Engine: 'lab' },
            },
            scenario: {
              file: 'sub/scenarios/cases.yaml',
              name: 'cases',
              case: 'full_load',
              params: [
                {
                  name: 'target_rpm',
                  value: 3000,
                  from: 'cli',
                  type: 'integer',
                  description: 'target rpm',
                },
              ],
              step_count: 1,
              steps: [],
              steps_omitted: 0,
              status: 'passed',
              over_at_ms: 200,
            },
          }),
          allowed: serverAllowed(4, startOk, notRunning),
          replay: null,
          runtime: defaultRuntime,
        },
        { type: 'synced', run_id: '1', last_seq: 1 },
      );

      expect(rig.front.timelineUrl.get()).toBe('api/timeline/1');

      expect(rig.front.scenario.get()).toMatchObject({
        case: 'full_load',
        params: [
          {
            name: 'target_rpm',
            value: 3000,
            from: 'cli',
            type: 'integer',
            description: 'target rpm',
          },
        ],
      });

      // check() forwards case
      const checkPromise = rig.front.check(
        { scenario: 'sub/scenarios/cases.yaml', case: 'idle', variant: 'hil' },
        { file: 'sub/simulation.yaml' },
      );
      const checkReq = rig.http.expectOne('api/check');
      expect(checkReq.request.body).toEqual({
        file: 'sub/simulation.yaml',
        disable: [],
        scenario: 'sub/scenarios/cases.yaml',
        case: 'idle',
        variant: 'hil',
      });
      checkReq.flush({
        check: {
          vehicle_sil_check: 1,
          file: 'sub/simulation.yaml',
          result: 'passed',
          errors: 0,
          warnings: 0,
          notes: 0,
          participants: [],
          networks: [],
          findings: [],
          scenario: {
            file: 'sub/scenarios/cases.yaml',
            name: 'cases',
            case: 'idle',
            cases: ['idle', 'full_load'],
            steps: 1,
          },
        },
      });
      const checked = await checkPromise;
      expect(checked.scenario?.case).toBe('idle');

      // Re-run directly from session.intent in one call
      const session = rig.front.low.session.session.get();
      expect(session?.intent).toEqual({
        scenario: 'sub/scenarios/cases.yaml',
        case: 'full_load',
        after_scenario: 'pause',
        variant: 'hil',
        params: { target_rpm: 3000, dry_run: false },
        connect: { Engine: 'lab' },
      });
      const rerun = rig.front.run.start(session!.intent!, { file: session!.file });
      const runReq = rig.http.expectOne('api/run');
      expect(runReq.request.body).toEqual({
        file: 'sub/simulation.yaml',
        disable: [],
        scenario: 'sub/scenarios/cases.yaml',
        case: 'full_load',
        after_scenario: 'pause',
        variant: 'hil',
        params: { target_rpm: 3000, dry_run: false },
        connect: { Engine: 'lab' },
      });
      runReq.flush({ instance: 'x', run_id: '2' });
      await rig.deliver(
        {
          type: 'session',
          session: summary({ file: 'sub/simulation.yaml', state: 'running' }, '2'),
        },
        event(stateEvent(1), '2'),
      );
      await expect(rerun).resolves.toBeUndefined();
    });
  });
});
