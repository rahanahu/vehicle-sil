import { getLowClient } from './front-low';
import { BATCH_MS } from './connection';
import { connect, createFront, until, watch } from './index';
import { createFrontWithTransport, connectWithTransport } from './front';
import { ActionError } from './front-types';
import { runInForeignRealm } from './testing/cross-realm';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { httpExample } from './testing/protocol-examples';
import {
  ANSWER_MS,
  alreadyRunning,
  notRunning,
  serverAllowed,
  startOk,
  stateEvent,
  summary,
  timeEvent,
  useFrontHarness,
  helloMsg,
} from './testing/front-harness';

describe('the front door: connect, watch, until, and initial sync', () => {
  const { event, open, running } = useFrontHarness();

  it('createFront makes the front at once without connecting when autoConnect: false', () => {
    const http = new FakeHttp();
    const fake = new FakeWebSockets();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      autoConnect: false,
      http: http.transport,
      socket: fake.factory,
    });
    try {
      expect(http.requests).toHaveLength(0);
      expect(fake.sockets).toHaveLength(0);
      // Before the app answered, a start without a file cannot be sent
      expect(front.controls.get().start.ok).toBe(false);
      getLowClient(front).connect();
      expect(fake.sockets).toHaveLength(1);
    } finally {
      front.close();
    }
  });

  it('createFront defaults to autoConnect: true, fetches /api/app, retries on reconnect, closes on signal, and rejects waitForSync', async () => {
    const http = new FakeHttp();
    const fake = new FakeWebSockets();
    const ac = new AbortController();
    const front = createFrontWithTransport({
      baseUrl: 'http://127.0.0.1:1/',
      token: 'secret',
      signal: ac.signal,
      http: http.transport,
      socket: fake.factory,
    });
    expect(fake.sockets).toHaveLength(1);
    const appReq1 = http.expectOne('api/app');
    appReq1.flush(null, { status: 503, statusText: 'Unavailable' });
    await vi.advanceTimersByTimeAsync(0);
    // Reconnect retries /api/app because initial fetch failed
    fake.last().open();
    fake.last().send(helloMsg({ stream_seq: 1, session: null }));
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    const appReq2 = http.expectOne('api/app');
    appReq2.flush(httpExample('app').response);
    await vi.advanceTimersByTimeAsync(0);
    expect(getLowClient(front).app.get()).not.toBeNull();

    ac.abort();
    expect(fake.last().closedByClient).toBe(true);

    expect(() =>
      createFrontWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        waitForSync: true,
      } as unknown as Parameters<typeof createFront>[0]),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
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

    it('supports failIf return forms, checks test before failIf, cleans up on thrown predicates, and validates options', async () => {
      let current: { value: number; err?: string } = { value: 0 };
      const listeners = new Set<(v: { value: number; err?: string }) => void>();
      const source = {
        get: () => current,
        subscribe: (fn: (v: { value: number; err?: string }) => void) => {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        },
      };
      const emit = (next: { value: number; err?: string }) => {
        current = next;
        for (const fn of [...listeners]) fn(next);
      };

      // test() wins over failIf() when both match the same value
      current = { value: 10, err: 'ignored' };
      await expect(
        until(source, (v) => v.value === 10, {
          failIf: () => 'should not trigger',
        }),
      ).resolves.toEqual({ value: 10, err: 'ignored' });
      expect(listeners.size).toBe(0);

      // ActionError returned by failIf is preserved as-is (including outcome and findings)
      const customErr = new ActionError('custom-code', 'custom message', 'unknown');
      current = { value: 0 };
      const pActionErr = until(source, (v) => v.value === 5, {
        failIf: (v) => (v.err ? customErr : null),
      });
      emit({ value: 1 }); // null -> keeps waiting
      emit({ value: 2, err: 'boom' });
      await expect(pActionErr).rejects.toBe(customErr);
      expect(listeners.size).toBe(0);

      // Reason object -> ActionError(code, message, 'refused')
      current = { value: 0 };
      const pReason = until(source, (v) => v.value === 5, {
        failIf: (v) => (v.err ? { code: 'bad-state', message: v.err } : undefined),
      });
      emit({ value: 1, err: 'state went wrong' });
      await expect(pReason).rejects.toMatchObject({
        code: 'bad-state',
        message: 'state went wrong',
        outcome: 'refused',
      });

      // Non-empty string, empty string, and true -> ActionError('failed', ..., 'refused')
      current = { value: 0, err: 'text reason' };
      await expect(
        until(source, () => false, { failIf: (v) => v.err ?? false }),
      ).rejects.toMatchObject({
        code: 'failed',
        message: 'text reason',
        outcome: 'refused',
      });

      await expect(until(source, () => false, { failIf: () => '' })).rejects.toMatchObject({
        code: 'failed',
        message: 'wait failed',
        outcome: 'refused',
      });

      await expect(until(source, () => false, { failIf: () => true })).rejects.toMatchObject({
        code: 'failed',
        message: 'wait failed',
        outcome: 'refused',
      });

      // Thrown predicate errors clean up subscriptions and timers and reject cleanly
      current = { value: 0 };
      const boom = new Error('predicate exploded');
      await expect(
        until(
          source,
          () => {
            throw boom;
          },
          { timeoutMs: 500 },
        ),
      ).rejects.toBe(boom);
      expect(listeners.size).toBe(0);

      const failBoom = new Error('failIf exploded');
      const pAsyncThrow = until(source, () => false, {
        timeoutMs: 500,
        failIf: (v) => {
          if (v.value === 9) throw failBoom;
          return null;
        },
      });
      emit({ value: 9 });
      await expect(pAsyncThrow).rejects.toBe(failBoom);
      expect(listeners.size).toBe(0);

      // Invalid failIf and signal options are refused
      await expect(
        until(source, () => false, { failIf: 'not-a-fn' as never }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      await expect(until(source, () => false, { signal: {} as never })).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
    });
  });

  describe('connect', () => {
    it('refuses to connect without options outside a page the server served, and does not remember it', async () => {
      const first = connect();
      await expect(first).rejects.toMatchObject({ code: 'no-token' });
      await expect(connect()).rejects.toMatchObject({ code: 'no-token' });
      await expect(connect({ waitForSync: true })).rejects.toMatchObject({
        code: 'no-token',
        outcome: 'refused',
      });
      await expect(connect(null as never)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(connect([] as never)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
      await expect(connect(123 as never)).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });
    });

    it('connect({ waitForSync: true }) without baseUrl resolves page defaults in a browser and supports overrides', async () => {
      const app = httpExample('app').response;
      const store = new Map<string, string>();
      const fakeWindow = {
        location: {
          href: 'http://127.0.0.1:8765/panel/#token=page-secret',
          hash: '#token=page-secret',
          pathname: '/panel/',
          search: '',
        },
        history: {
          state: null,
          replaceState: () => {
            fakeWindow.location.hash = '';
          },
        },
        sessionStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v);
          },
        },
      };
      vi.stubGlobal('window', fakeWindow);
      try {
        const http = new FakeHttp();
        const fake = new FakeWebSockets();
        const attempt = connectWithTransport({
          waitForSync: true,
          answerTimeoutMs: ANSWER_MS,
          http: http.transport,
          socket: fake.factory,
        });
        http.expectOne('api/app').flush(app);
        await Promise.resolve();
        expect(fake.last().url).toBe('ws://127.0.0.1:8765/ws');
        fake.last().open();
        expect(fake.last().greeting).toEqual([{ type: 'auth', token: 'page-secret' }]);
        fake.last().send(
          helloMsg({
            stream_seq: 1,
            instance: 'i1',
            allowed: serverAllowed(1, startOk, notRunning),
          }),
        );
        fake.last().send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
        const front = await attempt;
        expect(front.status.get().link).toBe('online');
        front.close();

        // Explicit token overrides page token, while undefined baseUrl/token keep page defaults.
        const http2 = new FakeHttp();
        const fake2 = new FakeWebSockets();
        const attempt2 = connectWithTransport({
          baseUrl: undefined,
          token: 'explicit-token',
          waitForSync: false,
          http: http2.transport,
          socket: fake2.factory,
        });
        http2.expectOne('api/app').flush(app);
        const front2 = await attempt2;
        fake2.last().open();
        expect(fake2.last().greeting).toEqual([{ type: 'auth', token: 'explicit-token' }]);
        front2.close();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('does not remember a failed connection with options either, and closes what it opened', async () => {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const attempt = connectWithTransport({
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

    it('connects with options without a token (for --no-auth servers) and defaults waitForSync to true', async () => {
      const http = new FakeHttp();
      const fake = new FakeWebSockets();
      const app = httpExample('app').response;
      let resolved = false;
      const attempt = connectWithTransport({
        baseUrl: 'http://127.0.0.1:1/',
        http: http.transport,
        socket: fake.factory,
      }).then((f) => {
        resolved = true;
        return f;
      });
      http.expectOne('api/app').flush(app);
      await Promise.resolve();
      await Promise.resolve();
      // Default waitForSync is true: connect() does not resolve until initial WS sync completes
      expect(resolved).toBe(false);
      expect(fake.sockets).toHaveLength(1);
      fake.last().open();
      expect(fake.last().greeting).toEqual([{ type: 'auth', token: '' }]);
      fake.last().send(helloMsg({ stream_seq: 1, allowed: serverAllowed(1, startOk, notRunning) }));
      fake.last().send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      const front = await attempt;
      expect(resolved).toBe(true);
      expect(front.status.get().link).toBe('online');
      front.close();
    });

    it('connect() tolerates transient initial WS drop within timeoutMs, supports signal abort, and allows explicit waitForSync: false', async () => {
      const app = httpExample('app').response;

      // 1. Transient initial WS drop recovers on reconnect within timeoutMs
      const http1 = new FakeHttp();
      const fake1 = new FakeWebSockets();
      const attempt1 = connectWithTransport({
        baseUrl: 'http://127.0.0.1:8765/#token=tok',
        timeoutMs: 5_000,
        http: http1.transport,
        socket: fake1.factory,
      });
      http1.expectOne('api/app').flush(app);
      await Promise.resolve();
      // First WS drops before hello/synced -> link becomes offline temporarily, must NOT immediately fail
      fake1.last().fail();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fake1.sockets.length).toBeGreaterThanOrEqual(2);
      fake1.last().open();
      fake1
        .last()
        .send(helloMsg({ stream_seq: 1, allowed: serverAllowed(1, startOk, notRunning) }));
      fake1.last().send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      const front1 = await attempt1;
      expect(front1.status.get().link).toBe('online');
      front1.close();

      // 2. signal aborts connect() and closes temporary Front
      const ac = new AbortController();
      const http2 = new FakeHttp();
      const fake2 = new FakeWebSockets();
      const attempt2 = connectWithTransport({
        baseUrl: 'http://127.0.0.1:8765/#token=tok',
        signal: ac.signal,
        http: http2.transport,
        socket: fake2.factory,
      }).catch((e: unknown) => e as ActionError);
      http2.expectOne('api/app').flush(app);
      await Promise.resolve();
      ac.abort();
      expect(await attempt2).toMatchObject({ code: 'aborted' });
      expect(fake2.last().closedByClient).toBe(true);

      // 3. Explicit waitForSync: false resolves immediately after /api/app
      const http3 = new FakeHttp();
      const fake3 = new FakeWebSockets();
      const attempt3 = connectWithTransport({
        baseUrl: 'http://127.0.0.1:8765/#token=tok',
        waitForSync: false,
        http: http3.transport,
        socket: fake3.factory,
      });
      http3.expectOne('api/app').flush(app);
      const front3 = await attempt3;
      expect(front3.status.get().link).toBe('connecting');
      front3.close();
    });

    it('connect(url, options) extracts #token=, supports waitForSync, and closes on sync failure', async () => {
      const app = httpExample('app').response;

      // 1. connect(serverUrl, { waitForSync: true }) extracts #token= and waits until WS synced
      const http1 = new FakeHttp();
      const fake1 = new FakeWebSockets();
      let resolved = false;
      const attempt1 = connectWithTransport('http://127.0.0.1:8765/#token=url-secret', {
        waitForSync: true,
        answerTimeoutMs: ANSWER_MS,
        http: http1.transport,
        socket: fake1.factory,
      }).then((f) => {
        resolved = true;
        return f;
      });
      http1.expectOne('api/app').flush(app);
      await Promise.resolve();
      await Promise.resolve();
      expect(resolved).toBe(false);
      expect(fake1.last().url).toBe('ws://127.0.0.1:8765/ws');
      fake1.last().open();
      expect(fake1.last().greeting).toEqual([{ type: 'auth', token: 'url-secret' }]);
      fake1.last().send(
        helloMsg({
          stream_seq: 1,
          instance: 'i1',
          allowed: serverAllowed(1, startOk, notRunning),
        }),
      );
      fake1.last().send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      const front1 = await attempt1;
      expect(resolved).toBe(true);
      expect(front1.status.get().link).toBe('online');
      front1.close();

      // 2. waitForSync: true closes the connection and rejects on rejected / offline / timeout
      const http2 = new FakeHttp();
      const fake2 = new FakeWebSockets();
      const attempt2 = connectWithTransport('http://127.0.0.1:8765/#token=bad', {
        waitForSync: true,
        answerTimeoutMs: ANSWER_MS,
        http: http2.transport,
        socket: fake2.factory,
      }).catch((e: unknown) => e as ActionError);
      http2.expectOne('api/app').flush(app);
      await Promise.resolve();
      fake2.last().open();
      fake2.last().send({
        type: 'error',
        run_id: null,
        code: 'unauthorized',
        message: 'bad token',
        detail: null,
      });
      expect(await attempt2).toMatchObject({ code: 'rejected', outcome: 'refused' });
      expect(fake2.last().closedByClient).toBe(true);

      const http3 = new FakeHttp();
      const fake3 = new FakeWebSockets();
      const attempt3 = connectWithTransport({
        baseUrl: 'http://127.0.0.1:8765/#token=tok',
        waitForSync: true,
        answerTimeoutMs: ANSWER_MS,
        http: http3.transport,
        socket: fake3.factory,
      }).catch((e: unknown) => e as ActionError);
      http3.expectOne('api/app').flush(app);
      await Promise.resolve();
      fake3.last().open();
      await vi.advanceTimersByTimeAsync(ANSWER_MS);
      expect(await attempt3).toMatchObject({ code: 'timeout', outcome: 'unknown' });
      expect(fake3.last().closedByClient).toBe(true);

      // 3. Invalid connect(url, options) forms and token conflict (without leaking tokens)
      const conflict = await connectWithTransport('http://127.0.0.1:8765/#token=secret-1', {
        token: 'secret-2',
        http: new FakeHttp().transport,
        socket: new FakeWebSockets().factory,
      }).catch((e: unknown) => e as ActionError);
      expect(conflict).toBeInstanceOf(ActionError);
      expect(conflict).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      expect((conflict as ActionError).message).not.toContain('secret-1');
      expect((conflict as ActionError).message).not.toContain('secret-2');

      await expect(
        connectWithTransport('http://127.0.0.1:8765/', {
          baseUrl: 'http://127.0.0.1:9999/',
        } as never),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });

      await expect(
        connectWithTransport('http://127.0.0.1:8765/', null as never),
      ).rejects.toMatchObject({
        code: 'invalid-argument',
        outcome: 'refused',
      });

      await expect(
        connectWithTransport({ baseUrl: 'http://127.0.0.1:8765/', waitForSync: 'yes' as never }),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });

      await expect(
        connectWithTransport({ baseUrl: 'http://127.0.0.1:8765/', wait_for_sync: true } as never),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      expect(() =>
        createFrontWithTransport({
          baseUrl: 'http://127.0.0.1:8765/',
          waitForSync: true,
        } as unknown as Parameters<typeof createFront>[0]),
      ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
    });
  });

  describe('front.synced()', () => {
    it('resolves when online, defaults timeoutMs to answerTimeoutMs, supports signal/failIf, and does not set status.problem', async () => {
      // Resolves on connecting -> online
      const rig = await open();
      expect(rig.front.status.get().link).toBe('connecting');
      const syncing = rig.front.synced();
      rig.socket.send(helloMsg({ stream_seq: 1, allowed: serverAllowed(1, startOk, notRunning) }));
      rig.socket.send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: null });
      const status = await syncing;
      expect(status.link).toBe('online');
      // Already online resolves immediately
      await expect(rig.front.synced()).resolves.toMatchObject({ link: 'online' });

      // Default timeout uses answerTimeoutMs and does NOT write to status.problem
      const rigTimeout = await open();
      const timed = rigTimeout.front.synced().catch((e: unknown) => e as ActionError);
      await vi.advanceTimersByTimeAsync(ANSWER_MS);
      expect(await timed).toMatchObject({ code: 'timeout', outcome: 'unknown' });
      expect(rigTimeout.front.status.get().problem).toBeNull();

      // Custom timeoutMs, signal abort, and caller failIf
      const rigOpts = await open();
      const ac = new AbortController();
      const pAbort = rigOpts.front
        .synced({ signal: ac.signal })
        .catch((e: unknown) => e as ActionError);
      ac.abort();
      expect(await pAbort).toMatchObject({ code: 'aborted', outcome: 'unknown' });
      expect(rigOpts.front.status.get().problem).toBeNull();

      const pFailIf = rigOpts.front
        .synced({ failIf: () => 'custom stop' })
        .catch((e: unknown) => e as ActionError);
      expect(await pFailIf).toMatchObject({
        code: 'failed',
        message: 'custom stop',
        outcome: 'refused',
      });

      await expect(rigOpts.front.synced({ bogus: 1 } as never)).rejects.toMatchObject({
        code: 'unknown-field',
        outcome: 'refused',
      });
    });

    it('rejects immediately on rejected, incompatible, offline, and close() (never offline on close)', async () => {
      // rejected
      const rigRej = await open();
      const pRej = rigRej.front.synced().catch((e: unknown) => e as ActionError);
      rigRej.socket.send({
        type: 'error',
        run_id: null,
        code: 'unauthorized',
        message: 'bad token',
        detail: null,
      });
      expect(await pRej).toMatchObject({ code: 'rejected', outcome: 'refused' });

      // incompatible
      const rigInc = await open();
      const pInc = rigInc.front.synced().catch((e: unknown) => e as ActionError);
      rigInc.socket.send({
        type: 'hello',
        vehicle_sil_gui: 99,
        version: '9.0.0',
        instance: 'x',
        session: null,
        replay: null,
      });
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      expect(await pInc).toMatchObject({ code: 'incompatible', outcome: 'refused' });

      // offline
      const rigOff = await open();
      const pOff = rigOff.front.synced().catch((e: unknown) => e as ActionError);
      rigOff.socket.fail();
      expect(await pOff).toMatchObject({ code: 'offline', outcome: 'refused' });

      // close() while waiting rejects with 'closed' (never 'offline')
      const rigClose = await open();
      const pClose = rigClose.front.synced().catch((e: unknown) => e as ActionError);
      rigClose.front.close();
      expect(await pClose).toMatchObject({ code: 'closed', outcome: 'refused' });

      // synced() called after close() rejects with 'closed'
      await expect(rigClose.front.synced()).rejects.toMatchObject({
        code: 'closed',
        outcome: 'refused',
      });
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
      rig.socket.send(
        helloMsg({
          stream_seq: 1,
          instance: 'inst-1',
          session: summary({}, '42'),
          allowed: serverAllowed(1, alreadyRunning),
        }),
      );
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

      rig2.socket.send(
        helloMsg({
          stream_seq: 1,
          instance: 'inst-1',
          session: summary({}, '42'),
          allowed: serverAllowed(2, alreadyRunning),
        }),
      );
      rig2.socket.send({ ...event(stateEvent(2), '42'), stream_seq: 2 });
      rig2.socket.send({ type: 'synced', stream_seq: 3, run_id: '42', last_seq: 12 });
      await Promise.resolve();
      await Promise.resolve();

      const timeReq = rig2.http.expectOne('api/time');
      expect(timeReq.request.body).toMatchObject({
        command: 'pause',
        run_id: '42',
        instance: 'inst-1',
        wait: true,
      });
      timeReq.flush({
        run_id: '42',
        command: { command: 'pause' },
        decision: {
          accepted: true,
          command: 'pause',
          id: 1,
          seq: 70,
          reason: null,
          message: null,
          time_epoch: 2,
        },
      });
      // State event also flushes on microtask without waiting BATCH_MS!
      rig2.socket.send({
        ...event(
          stateEvent(3, {
            paused: true,
            paused_at_ms: 500,
            paused_at_ns: 500_000_000,
            time_epoch: 2,
          }),
          '42',
        ),
        stream_seq: 4,
      });
      await expect(pausePromise).resolves.toBeUndefined();

      const forceReq = rig2.http.expectOne('api/stop-session');
      expect(forceReq.request.body).toEqual({ force: true, run_id: '42', instance: 'inst-1' });
      forceReq.flush({ instance: 'inst-1', run_id: '42' });
      await expect(forcePromise).resolves.toBeUndefined();

      // Third client: variable.write() while link === 'connecting' + immediate operation flush
      const rig3 = await open();
      const writePromise = rig3.front.variable('Engine.engine.offset').write(25);
      rig3.http.expectNone('api/write');
      rig3.socket.send(
        helloMsg({
          stream_seq: 1,
          instance: 'inst-1',
          session: {
            ...summary({}, '42'),
            variables: {
              state: 'ready',
              reason: null,
              initial: { state: 'ready' },
              peers: [
                {
                  name: 'Engine',
                  connected: true,
                  step0_eligible: true,
                  incarnation: 'inc-Engine',
                  connection_id: 1,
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
        }),
      );
      rig3.socket.send({ ...event(stateEvent(3), '42'), stream_seq: 2 });
      rig3.socket.send({ type: 'synced', stream_seq: 3, run_id: '42', last_seq: 13 });
      await Promise.resolve();
      await Promise.resolve();

      const writeReq = rig3.http.expectOne('api/write');
      expect(writeReq.request.body).toEqual({
        run_id: '42',
        instance: 'inst-1',
        writes: { Engine: { 'engine.offset': 25 } },
        targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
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
        run_id: '42',
        seq: 9,
        peer: 'Engine',
        name: 'engine.offset',
        value: 25,
        applied_at_ms: 100,
        late: false,
      });
    });

    it('rejects stop() and forceStop() with ActionError(not-running, refused) when no run is active after sync', async () => {
      // 1. Server has had no run yet (session: null)
      const rig = await open();
      const stopWhileConnecting = rig.front.run.stop().catch((e: unknown) => e as ActionError);
      rig.socket.send(
        helloMsg({ stream_seq: 1, allowed: serverAllowed(1, startOk, notRunning, notRunning) }),
      );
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
      rigEnded.socket.send(
        helloMsg({
          stream_seq: 1,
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
        }),
      );
      rigEnded.socket.send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 10 });
      expect(await stopEnded).toMatchObject({ code: 'not-running', outcome: 'refused' });
      rigEnded.http.expectNone('api/stop-session');
    });

    it('deduplicates concurrent stop() and forceStop() calls made while connecting', async () => {
      const rig = await open();
      const s1 = rig.front.run.stop();
      const s2 = rig.front.run.stop();
      expect(s1).toBe(s2);

      rig.socket.send(
        helloMsg({ stream_seq: 1, session: summary(), allowed: serverAllowed(1, alreadyRunning) }),
      );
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
        connectWithTransport({
          base_url: 'http://127.0.0.1:1/',
          http: http.transport,
          socket: fake.factory,
        } as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      await expect(
        connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          answer_timeout_ms: 500,
          http: http.transport,
          socket: fake.factory,
        } as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      await expect(
        connectWithTransport({
          baseUrl: 'http://127.0.0.1:1/',
          on_error: () => undefined,
          http: http.transport,
          socket: fake.factory,
        } as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      expect(http.requests).toHaveLength(0);
      expect(fake.sockets).toHaveLength(0);

      expect(() =>
        createFrontWithTransport({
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
        helloMsg({
          version: '0.7.0',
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
        }),
        { type: 'synced', run_id: '1', last_seq: 1 },
      );

      expect(rig.front.timeline_url.get()).toBe('api/timeline/1');

      expect(rig.front.scenario.get()).toMatchObject({
        case: 'full_load',
        params: [
          {
            name: 'target_rpm',
            value: 3000,
            from: 'cli',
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
          vehicle_sil_check: 2,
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
            cases: [
              { name: 'idle', only: null },
              { name: 'full_load', only: null },
            ],
            steps: 1,
          },
        },
      });
      const checked = await checkPromise;
      expect(checked.scenario?.case).toBe('idle');

      // Re-run directly from session.intent in one call
      const session = getLowClient(rig.front).session.session.get();
      expect(session?.intent).toEqual({
        scenario: 'sub/scenarios/cases.yaml',
        case: 'full_load',
        after_scenario: 'pause',
        variant: 'hil',
        params: { target_rpm: 3000, dry_run: false },
        connect: { Engine: 'lab' },
      });
      const rerun = rig.front.run.start(session!.intent!, {
        file: session!.file,
        waitUntil: 'accepted',
      });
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
        if_current: { instance: 'x', run_id: '1' },
      });
      runReq.flush({ instance: 'x', run_id: '2' });
      await rig.deliver(
        {
          type: 'session',
          session: summary({ file: 'sub/simulation.yaml', state: 'running' }, '2'),
        },
        event(stateEvent(1), '2'),
      );
      const rerunHandle = await rerun;
      expect(rerunHandle.run_id).toBe('2');
    });

    it('createFront(options?) auto-fills browser baseUrl and takeToken(window), and throws no-token in Node without baseUrl', () => {
      // In Node (no globalThis.window), omitting baseUrl throws ActionError('no-token')
      expect(() => createFront()).toThrow(
        expect.objectContaining({ code: 'no-token', outcome: 'refused' }),
      );
      expect(() => createFront({ watchPeriodMs: 50 })).toThrow(
        expect.objectContaining({ code: 'no-token', outcome: 'refused' }),
      );

      const globalRecord = globalThis as { window?: unknown };
      const prevWindow = globalRecord.window;
      const stored = new Map<string, string>();
      const replacedUrls: (string | null | undefined)[] = [];
      const mockWindow = {
        location: {
          href: 'http://127.0.0.1:8765/workbench/#token=browser-secret',
          hash: '#token=browser-secret',
          pathname: '/workbench/',
          search: '?ecu=Engine',
        },
        history: {
          state: { tab: 1 },
          replaceState(_data: unknown, _unused: string, url?: string | null) {
            replacedUrls.push(url);
            mockWindow.location.hash = '';
            mockWindow.location.href = 'http://127.0.0.1:8765/workbench/?ecu=Engine';
          },
        },
        sessionStorage: {
          getItem: (k: string) => stored.get(k) ?? null,
          setItem: (k: string, v: string) => {
            stored.set(k, v);
          },
        },
      };
      globalRecord.window = mockWindow;
      try {
        const http1 = new FakeHttp();
        const fake1 = new FakeWebSockets();
        const front1 = createFrontWithTransport({
          autoConnect: false,
          http: http1.transport,
          socket: fake1.factory,
        });
        expect(replacedUrls).toEqual(['/workbench/?ecu=Engine']);
        getLowClient(front1).connect();
        expect(fake1.last().url).toBe('ws://127.0.0.1:8765/ws');
        fake1.last().open();
        expect(fake1.last().greeting).toEqual([{ type: 'auth', token: 'browser-secret' }]);
        front1.close();

        // Subsequent zero-arg / same-origin calls read the token stored in sessionStorage; cross-origin never leaks it
        const fake2 = new FakeWebSockets();
        const front2 = createFrontWithTransport({
          baseUrl: 'http://127.0.0.1:8765/',
          autoConnect: false,
          socket: fake2.factory,
        });
        getLowClient(front2).connect();
        fake2.last().open();
        expect(fake2.last().greeting).toEqual([{ type: 'auth', token: 'browser-secret' }]);
        front2.close();

        const fakeCross = new FakeWebSockets();
        const frontCross = createFrontWithTransport({
          baseUrl: 'http://127.0.0.1:9999/',
          autoConnect: false,
          socket: fakeCross.factory,
        });
        getLowClient(frontCross).connect();
        fakeCross.last().open();
        expect(fakeCross.last().greeting).toEqual([{ type: 'auth', token: '' }]);
        frontCross.close();

        // Partial SSR window = {} or window = { location: {} } throws ActionError('no-token') rather than TypeError
        globalRecord.window = {};
        expect(() => createFront()).toThrow(
          expect.objectContaining({ name: 'ActionError', code: 'no-token', outcome: 'refused' }),
        );
        globalRecord.window = { location: {} };
        expect(() => createFront()).toThrow(
          expect.objectContaining({ name: 'ActionError', code: 'no-token', outcome: 'refused' }),
        );
      } finally {
        if (prevWindow === undefined) {
          delete globalRecord.window;
        } else {
          globalRecord.window = prevWindow;
        }
      }
    });

    it('accepts class and cross-realm plain configs while ignoring inherited fields', async () => {
      const vmJson = async (obj: Record<string, unknown>) =>
        (await runInForeignRealm(`JSON.parse(${JSON.stringify(JSON.stringify(obj))})`)) as Record<
          string,
          unknown
        >;
      const aborted = () => {
        const c = new AbortController();
        c.abort();
        return c.signal;
      };
      class FrontCfg {
        baseUrl = 'http://127.0.0.1:8765/';
        autoConnect = false;
        label() {
          return 'ok';
        }
      }
      class ConnectCfg {
        baseUrl = 'http://127.0.0.1:8765/';
        signal = aborted();
      }
      class ConnectExtraCfg {
        signal = aborted();
      }

      for (const fn of [createFront, createFrontWithTransport]) {
        fn(new FrontCfg()).close();
        fn(
          (await vmJson({
            baseUrl: 'http://127.0.0.1:8765/',
            autoConnect: false,
          })) as Parameters<typeof createFront>[0],
        ).close();
      }
      await expect(connect(new ConnectCfg())).rejects.toMatchObject({
        code: 'aborted',
        outcome: 'refused',
      });
      await expect(connect('http://127.0.0.1:8765/', new ConnectExtraCfg())).rejects.toMatchObject({
        code: 'aborted',
        outcome: 'refused',
      });
      const vmConnectOpts = await vmJson({ baseUrl: 'http://127.0.0.1:8765/', timeoutMs: 500 });
      vmConnectOpts['signal'] = aborted();
      await expect(
        connect(vmConnectOpts as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({
        code: 'aborted',
        outcome: 'refused',
      });
      const vmExtraOpts = await vmJson({ timeoutMs: 500 });
      vmExtraOpts['signal'] = aborted();
      await expect(
        connect('http://127.0.0.1:8765/', vmExtraOpts as unknown as Record<string, never>),
      ).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });

      // Inherited config getters are never read or honored
      let inheritedReads = 0;
      class InheritedAutoConnect {
        baseUrl = 'http://127.0.0.1:8765/';
        get autoConnect() {
          inheritedReads++;
          return 'not-a-boolean';
        }
      }
      class InheritedWaitForSync {
        baseUrl = 'http://127.0.0.1:8765/';
        signal = aborted();
        get waitForSync() {
          inheritedReads++;
          return 'not-a-boolean';
        }
      }
      createFrontWithTransport(
        Object.assign(new InheritedAutoConnect(), {
          http: new FakeHttp().transport,
          socket: new FakeWebSockets().factory,
        }) as unknown as Parameters<typeof createFrontWithTransport>[0],
      ).close();
      await expect(
        connect(new InheritedWaitForSync() as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({
        code: 'aborted',
        outcome: 'refused',
      });
      // Inherited baseUrl getter is never read (matches createFront Node no-token and avoids sync throws)
      class InheritedBaseThrowing {
        get baseUrl(): string {
          inheritedReads++;
          throw new Error('INHERITED_BASE_BOOM');
        }
      }
      await expect(
        connect(new InheritedBaseThrowing() as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({ code: 'no-token', outcome: 'refused' });
      expect(inheritedReads).toBe(0);

      // Own JSON "__proto__" keys cannot mutate copy prototypes or bypass unknown-field
      await expect(
        connect(
          JSON.parse(
            '{"baseUrl":"http://127.0.0.1:8765/","__proto__":{"waitForSync":false,"timeoutMs":123}}',
          ) as Parameters<typeof connect>[0],
        ),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });
      await expect(
        connect(
          'http://127.0.0.1:8765/',
          JSON.parse('{"__proto__":{"waitForSync":false}}') as Record<string, never>,
        ),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });

      // Proxy hiding http/socket (or baseUrl) from has trap is still rejected after own-key copying
      let injectedCalls = 0;
      const fakeHttp = () => {
        injectedCalls++;
      };
      const fakeSocket = () => {
        injectedCalls++;
      };
      const hiddenTransportProxy = new Proxy(
        { baseUrl: 'http://127.0.0.1:8765/', http: fakeHttp, socket: fakeSocket },
        { has: (t, k) => (k === 'http' || k === 'socket' ? false : k in t) },
      );
      await expect(
        connect(hiddenTransportProxy as unknown as Parameters<typeof connect>[0]),
      ).rejects.toMatchObject({ code: 'unknown-field', outcome: 'refused' });
      expect(injectedCalls).toBe(0);
      const hiddenBaseUrlProxy = new Proxy(
        { baseUrl: 'http://127.0.0.1:9999/' },
        { has: (t, k) => (k === 'baseUrl' ? false : k in t) },
      );
      await expect(
        connect('http://127.0.0.1:8765/', hiddenBaseUrlProxy as unknown as Record<string, never>),
      ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });

      // Throwing Proxy traps and own getters always reject asynchronously, never throw synchronously
      const throwingHas = new Proxy(
        {},
        {
          has() {
            throw new Error('HAS_BOOM');
          },
        },
      );
      const throwingOwnKeys = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error('OWNKEYS_BOOM');
          },
        },
      );
      const throwingGet = new Proxy(
        { baseUrl: 'http://127.0.0.1:8765/' },
        {
          get() {
            throw new Error('GET_BOOM');
          },
        },
      );
      const throwingGetter = Object.defineProperty({}, 'timeoutMs', {
        enumerable: true,
        get() {
          throw new Error('GETTER_BOOM');
        },
      });
      for (const bad of [throwingHas, throwingOwnKeys, throwingGet, throwingGetter]) {
        let p1!: Promise<unknown>;
        expect(() => {
          p1 = connect(bad as unknown as Parameters<typeof connect>[0]);
        }).not.toThrow();
        await expect(p1).rejects.toThrow();
        let p2!: Promise<unknown>;
        expect(() => {
          p2 = connect('http://127.0.0.1:8765/', bad as unknown as Record<string, never>);
        }).not.toThrow();
        await expect(p2).rejects.toThrow();
      }
    });

    it('rejects URL instances (same- or cross-realm), { href }, and non-HTTP(S) schemes across connect/createFront/createFrontWithTransport without touching window.location or leaking secrets', async () => {
      const badUrlObj = new URL(
        'http://secret-user:secret-pass@127.0.0.1:8765/#token=secret-url-obj',
      );
      const foreignUrlLike = await runInForeignRealm(`
        (() => {
          class ForeignURL { get href() { return 'http://secret-user:secret-pass@127.0.0.1:8765/#token=secret-url-obj'; } }
          return new ForeignURL();
        })()
      `);
      const badHrefObj = {
        href: 'http://secret-user:secret-pass@127.0.0.1:8765/#token=secret-url-obj',
      };
      const badInputs = [
        badUrlObj,
        Object.assign(new URL(badUrlObj.href), { baseUrl: 'http://127.0.0.1:8765/' }),
        foreignUrlLike,
        badHrefObj,
      ];
      const checkInvalid = (error: unknown) => {
        expect(error).toBeInstanceOf(ActionError);
        expect(error).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
        expect((error as { cause?: unknown }).cause).toBeUndefined();
        expect((error as { base?: unknown }).base).toBeUndefined();
        const msg = (error as Error).message;
        for (const secret of [
          'secret-user',
          'secret-pass',
          'secret-url-obj',
          'SECRET_USER',
          'SECRET',
          'secret-opaque',
          'localhost',
          '#token',
        ]) {
          expect(msg).not.toContain(secret);
        }
      };

      // Simulated browser with window.location and sessionStorage: zero fetch/WS calls must happen
      const globalRecord = globalThis as unknown as {
        window?: unknown;
        fetch?: unknown;
        WebSocket?: unknown;
      };
      const prevWindow = globalRecord.window;
      const prevFetch = globalRecord.fetch;
      const prevWs = globalRecord.WebSocket;
      const fetchCalls: string[] = [];
      const wsCalls: string[] = [];
      try {
        globalRecord.window = {
          location: { href: 'http://127.0.0.1:9999/run', pathname: '/run', search: '', hash: '' },
          history: { state: null, replaceState: () => undefined },
          sessionStorage: {
            getItem: () => 'WINDOW_TAB_TOKEN',
            setItem: () => undefined,
          },
        };
        globalRecord.fetch = (input: unknown) => {
          fetchCalls.push(String(input));
          return Promise.reject(new Error('unexpected fetch'));
        };
        globalRecord.WebSocket = class {
          constructor(url: string) {
            wsCalls.push(url);
          }
        };

        for (const bad of badInputs) {
          await expect(connect(bad as unknown as string)).rejects.toSatisfy(
            (err: unknown) => (checkInvalid(err), true),
          );
          await expect(
            connect('http://127.0.0.1:8765/', bad as unknown as Record<string, never>),
          ).rejects.toSatisfy((err: unknown) => (checkInvalid(err), true));
          for (const fn of [createFront, createFrontWithTransport]) {
            let caught: unknown;
            try {
              fn(bad as unknown as Parameters<typeof createFront>[0]);
            } catch (error) {
              caught = error;
            }
            checkInvalid(caught);
          }
        }

        // Non-HTTP(S) schemes must fail cleanly with ActionError and never echo secrets
        for (const badScheme of [
          'localhost:8500',
          'localhost:8765/#token=secret-opaque',
          'mailto:SECRET_USER@example.com#token=SECRET',
          'javascript:alert(1)#token=SECRET',
          'file:///etc/passwd#token=SECRET',
          'ws://127.0.0.1:8765/#token=SECRET',
        ]) {
          await expect(connect(badScheme)).rejects.toSatisfy(
            (err: unknown) => (checkInvalid(err), true),
          );
          let caught: unknown;
          try {
            createFront({ baseUrl: badScheme });
          } catch (error) {
            caught = error;
          }
          checkInvalid(caught);
        }

        // Inherited baseUrl getter is ignored in browser too, falling back to window.location like createFront()
        let browserInhReads = 0;
        const browserInhBase = Object.create({
          get baseUrl() {
            browserInhReads++;
            return 'http://127.0.0.1:8765/';
          },
        });
        await expect(
          connect(
            Object.assign(browserInhBase, {
              signal: AbortSignal.abort(),
            }) as unknown as Parameters<typeof connect>[0],
          ),
        ).rejects.toMatchObject({ code: 'aborted', outcome: 'refused' });
        expect(browserInhReads).toBe(0);

        expect(fetchCalls).toEqual([]);
        expect(wsCalls).toEqual([]);
      } finally {
        if (prevWindow === undefined) delete globalRecord.window;
        else globalRecord.window = prevWindow;
        if (prevFetch === undefined) delete globalRecord.fetch;
        else globalRecord.fetch = prevFetch;
        if (prevWs === undefined) delete globalRecord.WebSocket;
        else globalRecord.WebSocket = prevWs;
      }
    });
  });
});
