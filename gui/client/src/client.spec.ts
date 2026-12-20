import { DEFAULT_LIMITS, createClient, defaultOrigin, isNode } from './client';
import { BATCH_MS } from './connection';
import { ActionError } from './front-types';
import { DEFAULT_TIMEOUT_MS, HttpError, fetchTransport } from './http';
import { normalizeCanMonitorRegistryUri } from './protocol';
import { runInForeignRealm } from './testing/cross-realm';
import { FakeHttp } from './testing/fake-http';
import { FakeWebSockets } from './testing/fake-web-socket';
import { httpExample } from './testing/protocol-examples';

/** Fake fetch. Keeps the URLs and options it was called with, and returns the chosen answer. */
function fakeFetch(answer: () => Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer();
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const json = (body: unknown, status = 200, statusText = 'OK') =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      statusText,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

describe('fetchTransport', () => {
  it('sends the token, and on a POST the JSON body and the Origin it was given', async () => {
    const { calls, fetch } = fakeFetch(() => json({ session: null }));
    const send = fetchTransport({
      baseUrl: 'http://127.0.0.1:8765/gui/',
      token: 'secret',
      origin: 'http://127.0.0.1:8765',
      fetch,
    });
    const outcome = await new Promise((done) =>
      send({ method: 'POST', path: 'api/stop', body: { force: false } }, done),
    );
    expect(outcome).toEqual({ ok: true, body: { session: null } });
    expect(calls[0].url).toBe('http://127.0.0.1:8765/gui/api/stop');
    expect(calls[0].init).toMatchObject({
      method: 'POST',
      body: '{"force":false}',
      headers: {
        Authorization: 'Bearer secret',
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:8765',
      },
    });
    await new Promise((done) => send({ method: 'GET', path: 'api/app' }, done));
    expect(calls[1].init).toMatchObject({
      method: 'GET',
      headers: { Authorization: 'Bearer secret' },
      // Do not follow redirects (never send the token elsewhere)
      redirect: 'error',
    });
    expect(calls[1].init.headers).not.toHaveProperty('Origin');
    expect(calls[0].init).not.toHaveProperty('keepalive');
    expect(calls[1].init).not.toHaveProperty('keepalive');
  });

  it('forwards optional keepalive to fetch()', async () => {
    const { calls, fetch } = fakeFetch(() => json({ run_id: '1', operation: 1 }));
    const send = fetchTransport({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'secret',
      fetch,
    });
    await new Promise((done) =>
      send({ method: 'POST', path: 'api/write', body: {}, keepalive: true }, done),
    );
    await new Promise((done) =>
      send({ method: 'POST', path: 'api/write', body: {}, keepalive: false }, done),
    );
    expect(calls[0].init.keepalive).toBe(true);
    expect(calls[1].init.keepalive).toBe(false);
  });

  it('turns an aborted request into status 0 with the time it waited', async () => {
    vi.useFakeTimers();
    try {
      const send = fetchTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 't',
        timeoutMs: 1000,
        fetch: ((_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          )) as typeof globalThis.fetch,
      });
      const outcome = new Promise<{ ok: boolean; error?: HttpError }>((done) =>
        send({ method: 'POST', path: 'api/run', body: {} }, done),
      );
      await vi.advanceTimersByTimeAsync(1000);
      const { ok, error } = await outcome;
      expect(ok).toBe(false);
      expect([error?.status, error?.timedOut, error?.message]).toEqual([
        0,
        true,
        'no answer from POST api/run within 1 s',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a time-out while the body comes as no answer, not as an unreadable body', async () => {
    vi.useFakeTimers();
    try {
      const send = fetchTransport({
        baseUrl: 'http://127.0.0.1:1/',
        token: 't',
        timeoutMs: 1000,
        // The headers arrived, but the body never finishes arriving
        fetch: ((_url: string, init: RequestInit) =>
          Promise.resolve({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: () =>
              new Promise((_resolve, reject) =>
                init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
              ),
          } as unknown as Response)) as typeof globalThis.fetch,
      });
      const outcome = new Promise<{ ok: boolean; error?: HttpError }>((done) =>
        send({ method: 'GET', path: 'api/app' }, done),
      );
      await vi.advanceTimersByTimeAsync(1000);
      const { ok, error } = await outcome;
      expect([ok, error?.timedOut]).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not a time-out when the server could not be reached', () => {
    expect(new HttpError(0, 'fetch failed', null).timedOut).toBe(false);
    expect(HttpError.noAnswer('POST', 'api/run', 2000).message).toBe(
      'no answer from POST api/run within 2 s',
    );
  });

  it('turns the server error form into an HttpError with its message, and a lost server into status 0', async () => {
    const refused = httpExample('error-already-running');
    const answers = [
      () => json(refused?.response, 409, 'Conflict'),
      () => Promise.resolve(new Response('not json', { status: 502, statusText: 'Bad Gateway' })),
      () => Promise.reject(new TypeError('fetch failed')),
    ];
    const errors: HttpError[] = [];
    for (const answer of answers) {
      const { fetch } = fakeFetch(answer);
      const send = fetchTransport({ baseUrl: 'http://127.0.0.1:1/', token: 't', fetch });
      const outcome = await new Promise<{ ok: boolean; error?: HttpError }>((done) =>
        send({ method: 'POST', path: 'api/run', body: {} }, done),
      );
      expect(outcome.ok).toBe(false);
      if (outcome.error) errors.push(outcome.error);
    }
    expect(errors.map((e) => [e.status, e.problem?.code ?? null])).toEqual([
      [409, 'already-running'],
      [502, null],
      [0, null],
    ]);
    expect(errors[0].message).toBe(
      (refused?.response as { error: { message: string } }).error.message,
    );
    expect(errors[1].message).toBe('HTTP 502 Bad Gateway');
  });
});

describe('createClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('outside a browser, sends the server origin itself (the server takes no other)', async () => {
    const app = httpExample('app').response;
    const run = httpExample('run').response;
    let call = 0;
    const { calls, fetch } = fakeFetch(() => json(call++ === 0 ? app : run));
    vi.stubGlobal('fetch', fetch);
    const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', token: 'secret' });
    await client.loadApp();
    await client.run.start({ file: 'a.yaml', disable: [] });
    expect(calls.map((c) => (c.init.headers as Record<string, string>)['Origin'])).toEqual([
      undefined,
      'http://127.0.0.1:8765',
    ]);
    client.close();
  });

  it('knows the server and the limits as soon as api/app answers', async () => {
    const http = new FakeHttp();
    const client = createClient({
      baseUrl: 'http://127.0.0.1:1/',
      token: 't',
      http: http.transport,
    });
    expect(client.app.get()).toBeNull();
    expect(client.limits.get()).toEqual(DEFAULT_LIMITS);
    const loaded = client.loadApp();
    const app = httpExample('app').response as {
      limits: { speed_max: number; step_ms_max: number };
    };
    http.expectOne('api/app').flush(app);
    // Set within the same call as the answer (without waiting for the Promise to resolve)
    expect(client.app.get()?.instance).toBe('0123456789abcdef');
    expect(client.limits.get()).toMatchObject({
      speed_max: app.limits.speed_max,
      step_ms_max: app.limits.step_ms_max,
    });
    await expect(loaded).resolves.toMatchObject({ instance: '0123456789abcdef' });
    client.close();
  });

  it('sends the Origin by default only on Node', () => {
    expect(
      defaultOrigin('http://127.0.0.1:8765/gui/', { process: { versions: { node: '24.0.0' } } }),
    ).toBe('http://127.0.0.1:8765');
    // Browsers and Web Workers (no process): the browser adds it. The second WebSocket argument is not used
    expect(defaultOrigin('http://127.0.0.1:8765/', {})).toBeUndefined();
    expect(defaultOrigin('http://127.0.0.1:8765/', { process: {} })).toBeUndefined();
    expect(isNode()).toBe(true);
  });

  it('waits for a check as long as the server lets it run, and a little more', async () => {
    const http = new FakeHttp();
    const client = createClient({
      baseUrl: 'http://127.0.0.1:1/',
      token: 't',
      http: http.transport,
    });
    void client.check({ file: 'a.yaml', disable: [] }).catch(() => undefined);
    // One check at a time: up to check_timeout_s for waiting its turn and up to check_timeout_s for the check
    expect(http.expectOne('api/check').request.timeoutMs).toBe(
      2 * DEFAULT_LIMITS.check_timeout_s * 1000 + DEFAULT_TIMEOUT_MS,
    );
    client.close();
  });

  it('connects again after close(), from where it was', () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeWebSockets();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        socket: fake.factory,
        http: new FakeHttp().transport,
      });
      client.connect();
      client.connect(); // A second call does nothing
      expect(fake.sockets).toHaveLength(1);
      fake.last().open();
      fake.last().send({
        type: 'hello',
        vehicle_sil_gui: 7,
        stream_seq: 0,
        instance: 'i',
        session: null,
        allowed: {
          start: { ok: true, reason: null, message: null },
          stop: { ok: false, reason: 'not-running', message: 'not running' },
          force: { ok: false, reason: 'not-running', message: 'not running' },
          save: { ok: true, reason: null, message: null, caution: null },
        },
        replay: null,
        runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      });
      vi.advanceTimersByTime(BATCH_MS);
      client.close();
      expect(fake.last().closedByClient).toBe(true);
      expect(client.connection.state.get()).toBe('closed');
      client.connect();
      expect(fake.sockets).toHaveLength(2);
      fake.last().open();
      expect(fake.last().greeting).toEqual([{ type: 'auth', token: 'secret' }]);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows only the parts that are safe to use from outside', () => {
    const client = createClient({
      baseUrl: 'http://127.0.0.1:1/',
      token: 't',
      http: new FakeHttp().transport,
    });
    expect(Object.keys(client.connection).sort()).toEqual(
      [
        'epoch',
        'failures',
        'lastClose',
        'onBatch',
        'onUnreadable',
        'state',
        'tryAgainReason',
      ].sort(),
    );
    expect(client.session).not.toHaveProperty('resumeFields');
    expect(client.time).not.toHaveProperty('dispose');
    client.close();
  });

  it('connects without a token (for --no-auth servers) and omits Authorization header', async () => {
    const { calls, fetch } = fakeFetch(() => json({ session: null }));
    const send = fetchTransport({
      baseUrl: 'http://127.0.0.1:8765/',
      fetch,
    });
    const outcome = await new Promise((done) => send({ method: 'GET', path: 'api/app' }, done));
    expect(outcome).toEqual({ ok: true, body: { session: null } });
    expect(calls[0].init.headers).not.toHaveProperty('Authorization');

    const fake = new FakeWebSockets();
    let token: string | null = null;
    const client = createClient({
      baseUrl: 'https://example.test/gui/',
      token: () => token,
      socket: fake.factory,
      http: new FakeHttp().transport,
    });
    client.connect();
    expect(fake.sockets).toHaveLength(1);
    fake.last().open();
    expect(fake.last().url).toBe('wss://example.test/gui/ws');
    expect(fake.last().greeting).toEqual([{ type: 'auth', token: '' }]);
    client.close();
    expect(fake.last().closedByClient).toBe(true);

    token = 'secret';
    client.connect();
    expect(fake.sockets).toHaveLength(2);
    fake.last().open();
    expect(fake.last().greeting).toEqual([{ type: 'auth', token: 'secret' }]);
    client.close();
    expect(fake.last().closedByClient).toBe(true);
  });

  it('rejects unknown and invalid ClientOptions fields at runtime', () => {
    expect(() =>
      createClient({ base_url: 'http://127.0.0.1:8765/' } as unknown as Parameters<
        typeof createClient
      >[0]),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
    expect(() =>
      createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        answer_timeout_ms: 1000,
      } as unknown as Parameters<typeof createClient>[0]),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
    expect(() =>
      createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        on_error: () => undefined,
      } as unknown as Parameters<typeof createClient>[0]),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
    expect(() =>
      createClient({ baseUrl: '' } as unknown as Parameters<typeof createClient>[0]),
    ).toThrow(expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }));
    expect(() => createClient({ baseUrl: 'http://127.0.0.1:8765/', answerTimeoutMs: 0 })).toThrow(
      expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }),
    );
    expect(() =>
      createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        batch_ms: 16,
      } as unknown as Parameters<typeof createClient>[0]),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
    expect(() =>
      createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        watch_period_ms: 20,
      } as unknown as Parameters<typeof createClient>[0]),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
    for (const badBatch of [
      -1,
      1001,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -Infinity,
      '16',
      null,
    ]) {
      expect(() =>
        createClient({
          baseUrl: 'http://127.0.0.1:8765/',
          batchMs: badBatch as unknown as number,
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }));
    }
    for (const badPeriod of [
      -1,
      0,
      19,
      19.999,
      60_001,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -Infinity,
      '20',
      null,
    ]) {
      expect(() =>
        createClient({
          baseUrl: 'http://127.0.0.1:8765/',
          watchPeriodMs: badPeriod as unknown as number,
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }));
    }
  });

  it('applies valid batchMs and watchPeriodMs (with tier rounding and server limits clamping)', async () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeWebSockets();
      const http = new FakeHttp();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        token: 'secret',
        batchMs: 16,
        watchPeriodMs: 35,
        socket: fake.factory,
        http: http.transport,
      });
      const batches: unknown[][] = [];
      client.connection.onBatch((b) => batches.push([...b]));
      client.connect();
      fake.last().open();

      // batchMs: 16 delivers non-immediate frames at 16 ms (not 15 ms)
      fake.last().send({
        type: 'hello',
        vehicle_sil_gui: 7,
        stream_seq: 0,
        instance: 'i',
        session: null,
        allowed: {
          start: { ok: true, reason: null, message: null },
          stop: { ok: false, reason: 'not-running', message: 'not running' },
          force: { ok: false, reason: 'not-running', message: 'not running' },
          save: { ok: true, reason: null, message: null, caution: null },
        },
        replay: null,
        runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      });
      vi.advanceTimersByTime(15);
      expect(batches).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(batches).toHaveLength(1);

      // watchPeriodMs: 35 rounds down via WATCH_PERIODS_MS to 20 ms for default watches and binds
      const watch = client.variables.watch([{ peer: 'Engine', name: 'engine.speed' }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.last().sent.filter((m) => (m as { type: string }).type === 'watch')).toEqual([
        {
          type: 'watch',
          id: 1,
          variables: [{ peer: 'Engine', name: 'engine.speed' }],
          period_ms: 20,
        },
      ]);
      watch.close();
      await vi.advanceTimersByTimeAsync(0);

      // Server limits still clamp watchPeriodMs (e.g. server min 50 ms clamps 35 -> 50)
      const app = httpExample('app').response as {
        limits: Record<string, number>;
      };
      const load = client.loadApp();
      http
        .expectOne('api/app')
        .flush({ ...app, limits: { ...app.limits, watch_period_ms_min: 50 } });
      await load;
      const clamped = client.variables.bind({ peer: 'Engine', name: 'engine.speed' });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        fake
          .last()
          .sent.filter((m) => (m as { type: string }).type === 'watch')
          .at(-1),
      ).toEqual({
        type: 'watch',
        id: 2,
        variables: [{ peer: 'Engine', name: 'engine.speed' }],
        period_ms: 50,
      });
      clamped.close();
      client.close();

      // Boundary values 0, 1000, 20, 60_000 all construct cleanly
      const fast = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        batchMs: 0,
        watchPeriodMs: 20,
        socket: fake.factory,
        http: http.transport,
      });
      const slow = createClient({
        baseUrl: 'http://127.0.0.1:1/',
        batchMs: 1000,
        watchPeriodMs: 60_000,
        socket: fake.factory,
        http: http.transport,
      });
      fast.close();
      slow.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('extracts #token= from baseUrl for HTTP and WebSocket, strips fragments, and checks conflicts', async () => {
    const app = httpExample('app').response;
    const { calls, fetch } = fakeFetch(() => json(app));
    vi.stubGlobal('fetch', fetch);

    // 1. baseUrl with #token= and no options.token uses URL token for HTTP & WS and strips hash
    const fake = new FakeWebSockets();
    const client = createClient({
      baseUrl: 'http://127.0.0.1:8765/gui/#token=from%20url',
      socket: fake.factory,
    });
    await client.loadApp();
    expect(calls[0].url).toBe('http://127.0.0.1:8765/gui/api/app');
    expect((calls[0].init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer from url',
    );
    client.connect();
    fake.last().open();
    expect(fake.last().url).toBe('ws://127.0.0.1:8765/gui/ws');
    expect(fake.last().greeting).toEqual([{ type: 'auth', token: 'from url' }]);
    client.close();

    // 2. Explicit null token falls back to #token=; matching string token succeeds
    const fakeMatch = new FakeWebSockets();
    const matchClient = createClient({
      baseUrl: 'http://127.0.0.1:8765/#token=same-tok',
      token: 'same-tok',
      socket: fakeMatch.factory,
      http: new FakeHttp().transport,
    });
    matchClient.connect();
    fakeMatch.last().open();
    expect(fakeMatch.last().greeting).toEqual([{ type: 'auth', token: 'same-tok' }]);
    matchClient.close();

    const fakeNull = new FakeWebSockets();
    const nullClient = createClient({
      baseUrl: 'http://127.0.0.1:8765/#token=url-tok',
      token: null,
      socket: fakeNull.factory,
      http: new FakeHttp().transport,
    });
    nullClient.connect();
    fakeNull.last().open();
    expect(fakeNull.last().greeting).toEqual([{ type: 'auth', token: 'url-tok' }]);
    nullClient.close();

    // 3. Conflicting string token rejects without echoing either token
    let stringConflict: unknown;
    try {
      createClient({
        baseUrl: 'http://127.0.0.1:8765/#token=secret-url-token',
        token: 'secret-opt-token',
      });
    } catch (error) {
      stringConflict = error;
    }
    expect(stringConflict).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    expect((stringConflict as Error).message).not.toContain('secret-url-token');
    expect((stringConflict as Error).message).not.toContain('secret-opt-token');

    // 3b. Invalid baseUrl rejects without echoing credentials, fragment, or token
    let invalidBaseUrl: unknown;
    try {
      createClient({
        baseUrl: 'http://secret-user:secret-pass@bad host/#token=secret-url-token',
      });
    } catch (error) {
      invalidBaseUrl = error;
    }
    expect(invalidBaseUrl).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    expect((invalidBaseUrl as Error).message).not.toContain('secret-user');
    expect((invalidBaseUrl as Error).message).not.toContain('secret-pass');
    expect((invalidBaseUrl as Error).message).not.toContain('secret-url-token');
    expect((invalidBaseUrl as Error).message).not.toContain('#token');

    // 3c. URL instance options, { href }, and non-HTTP(S) schemes reject without leaking secrets
    const urlWithBaseUrl = Object.assign(
      new URL('http://secret-user:secret-pass@127.0.0.1:8765/#token=secret-url-opt'),
      { baseUrl: 'http://127.0.0.1:8765/' },
    );
    const foreignUrlLike = await runInForeignRealm(`
      (() => {
        class ForeignURL { get href() { return 'http://secret-user:secret-pass@127.0.0.1:8765/#token=secret-url-opt'; } }
        return Object.assign(new ForeignURL(), { baseUrl: 'http://127.0.0.1:8765/' });
      })()
    `);
    for (const badOpts of [
      new URL('http://secret-user:secret-pass@127.0.0.1:8765/#token=secret-url-opt'),
      urlWithBaseUrl,
      foreignUrlLike,
      { href: 'http://secret-user:secret-pass@127.0.0.1:8765/#token=secret-url-opt' },
    ]) {
      let caught: unknown;
      try {
        createClient(badOpts as unknown as Parameters<typeof createClient>[0]);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ActionError);
      expect(caught).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      expect((caught as Error).message).not.toContain('secret-url-opt');
      expect((caught as Error).message).not.toContain('secret-pass');
    }

    // 3d. Class config instances and cross-realm plain objects work; inherited config fields are ignored
    class ClientConfig {
      baseUrl = 'http://127.0.0.1:8765/';
      helper(): string {
        return this.baseUrl;
      }
    }
    const fakeCfg = new FakeWebSockets();
    const classClient = createClient(
      Object.assign(new ClientConfig(), {
        http: new FakeHttp().transport,
        socket: fakeCfg.factory,
      }),
    );
    classClient.close();
    const vmPlainClientOpts = (await runInForeignRealm(
      'JSON.parse(\'{"baseUrl":"http://127.0.0.1:8765/"}\')',
    )) as Record<string, unknown>;
    vmPlainClientOpts['http'] = new FakeHttp().transport;
    vmPlainClientOpts['socket'] = fakeCfg.factory;
    const vmClient = createClient(
      vmPlainClientOpts as unknown as Parameters<typeof createClient>[0],
    );
    vmClient.close();

    let inheritedReads = 0;
    class InheritedBaseConfig {
      get baseUrl() {
        inheritedReads++;
        return 'http://127.0.0.1:8765/';
      }
    }
    expect(() =>
      createClient(new InheritedBaseConfig() as unknown as Parameters<typeof createClient>[0]),
    ).toThrow(expect.objectContaining({ code: 'invalid-argument', outcome: 'refused' }));
    class InheritedTokenConfig {
      baseUrl = 'http://127.0.0.1:8765/';
      get token() {
        inheritedReads++;
        return 'inherited-secret';
      }
    }
    const inheritedTokenClient = createClient(new InheritedTokenConfig());
    inheritedTokenClient.close();
    expect(() =>
      createClient(
        JSON.parse(
          '{"baseUrl":"http://127.0.0.1:8765/","__proto__":{"token":"bad"}}',
        ) as Parameters<typeof createClient>[0],
      ),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
    expect(inheritedReads).toBe(0);

    for (const badScheme of [
      'localhost:8500',
      'localhost:8765/#token=secret-opaque',
      'mailto:SECRET_USER@example.com#token=SECRET',
      'javascript:alert(1)#token=SECRET',
      'file:///etc/passwd#token=SECRET',
      'ws://127.0.0.1:8765/#token=SECRET',
    ]) {
      let caught: unknown;
      try {
        createClient({ baseUrl: badScheme });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ActionError);
      expect(caught).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
      expect((caught as { cause?: unknown }).cause).toBeUndefined();
      expect((caught as { base?: unknown }).base).toBeUndefined();
      const msg = (caught as Error).message;
      expect(msg).not.toContain('SECRET');
      expect(msg).not.toContain('secret-opaque');
      expect(msg).not.toContain('localhost');
      expect(msg).not.toContain('#token');
    }

    // 4. Token function: falls back to urlToken on null/undefined, allows matching, rejects conflict
    let dynToken: string | null = null;
    const fakeFn = new FakeWebSockets();
    const fnCalls: { url: string; init: RequestInit }[] = [];
    const fnFetch = ((url: string, init: RequestInit) => {
      fnCalls.push({ url, init });
      return json(app);
    }) as typeof globalThis.fetch;
    vi.stubGlobal('fetch', fnFetch);
    const fnClient = createClient({
      baseUrl: 'http://127.0.0.1:8765/#token=fn-url-tok',
      token: () => dynToken,
      socket: fakeFn.factory,
    });
    await fnClient.loadApp();
    expect((fnCalls[0].init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer fn-url-tok',
    );
    fnClient.connect();
    fakeFn.last().open();
    expect(fakeFn.last().greeting).toEqual([{ type: 'auth', token: 'fn-url-tok' }]);
    fnClient.close();

    dynToken = 'fn-url-tok';
    await fnClient.loadApp();
    expect((fnCalls[1].init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer fn-url-tok',
    );

    dynToken = 'other-secret';
    const dynamicConflict = await fnClient.loadApp().catch((e: unknown) => e as Error);
    expect(dynamicConflict).toBeInstanceOf(Error);
    expect(dynamicConflict).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    expect((dynamicConflict as Error).message).not.toContain('fn-url-tok');
    expect((dynamicConflict as Error).message).not.toContain('other-secret');

    // Eager conflict when token function already returns a differing value at construction
    let eagerFnConflict: unknown;
    try {
      createClient({
        baseUrl: 'http://127.0.0.1:8765/#token=tok-a',
        token: () => 'tok-b',
      });
    } catch (error) {
      eagerFnConflict = error;
    }
    expect(eagerFnConflict).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    expect((eagerFnConflict as Error).message).not.toContain('tok-a');
    expect((eagerFnConflict as Error).message).not.toContain('tok-b');

    // 5. Invalid baseUrl redacts #fragment in error message, and createClient still rejects waitForSync
    let badUrlErr: unknown;
    try {
      createClient({ baseUrl: 'not-a-url#token=do-not-leak' });
    } catch (error) {
      badUrlErr = error;
    }
    expect(badUrlErr).toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
    expect((badUrlErr as Error).message).not.toContain('do-not-leak');
    expect((badUrlErr as Error).message).not.toContain('#token');

    expect(() =>
      createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        waitForSync: true,
      } as unknown as Parameters<typeof createClient>[0]),
    ).toThrow(expect.objectContaining({ code: 'unknown-field', outcome: 'refused' }));
  });
});

describe('CanMonitor loopback shorthands, waitCanMonitorReady, and saveScenario', () => {
  it('normalizes loopback shorthands without rewriting non-loopback or invalid URIs', () => {
    expect(normalizeCanMonitorRegistryUri('127.0.0.1:8500')).toBe('silkit://127.0.0.1:8500');
    expect(normalizeCanMonitorRegistryUri('localhost:8501')).toBe('silkit://localhost:8501');
    expect(normalizeCanMonitorRegistryUri('[::1]:8502')).toBe('silkit://[::1]:8502');
    expect(normalizeCanMonitorRegistryUri(':8503')).toBe('silkit://127.0.0.1:8503');
    expect(normalizeCanMonitorRegistryUri('LOCALHOST:8504')).toBe('silkit://LOCALHOST:8504');
    expect(normalizeCanMonitorRegistryUri('silkit://127.0.0.1:8505')).toBe(
      'silkit://127.0.0.1:8505',
    );

    for (const bad of [
      '',
      '  localhost:8504  ',
      '0.0.0.0:8500',
      '[::]:8500',
      '192.168.1.10:8500',
      'example.com:8500',
      'http://127.0.0.1:8500',
      'user@127.0.0.1:8500',
      'silkit://user@127.0.0.1:8500',
      '[::1%eth0]:8500',
      '127.0.0.1:8500/path',
      '127.0.0.1:8500?x=1',
      '127.0.0.1:8500#frag',
      '127.1:8500',
      '0177.0.0.1:8500',
      ':0',
      ':65536',
    ]) {
      expect(normalizeCanMonitorRegistryUri(bad), bad).toBe(bad);
    }
  });

  it('supports startCanMonitor({ waitReady: true }), waitCanMonitorReady over WS and HTTP fallback, and saveScenario', async () => {
    vi.useFakeTimers();
    try {
      const http = new FakeHttp();
      const sockets = new FakeWebSockets();
      const client = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'secret',
        http: http.transport,
        socket: sockets.factory,
      });

      const makeCanSummary = (state: 'waiting' | 'recording' | 'ended') => ({
        state,
        reason: null,
        networks: ['CAN1'],
        total_frames: 0,
        kept_frames: 0,
        oldest_seq: null,
        latest_seq: 0,
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      });

      // 1. saveScenario posts to api/scenario and parses ScenarioSaveResponse
      const saveP = client.saveScenario({
        file: 'scenarios/a.yaml',
        text: 'vehicle_sil_scenario: 2\nsteps: []\n',
        overwrite: true,
      });
      const saveReq = http.expectOne('api/scenario');
      expect(saveReq.request.method).toBe('POST');
      expect(saveReq.request.body).toEqual({
        file: 'scenarios/a.yaml',
        text: 'vehicle_sil_scenario: 2\nsteps: []\n',
        overwrite: true,
      });
      saveReq.flush({ file: 'scenarios/a.yaml', stamp: 'c'.repeat(64) });
      await expect(saveP).resolves.toEqual({ file: 'scenarios/a.yaml', stamp: 'c'.repeat(64) });

      // 2. startCanMonitor normalizes shorthand and waits for recording over WS while ignoring stale monitor IDs
      client.connect();
      const sock = sockets.last();
      sock.open();
      sock.send({
        type: 'hello',
        vehicle_sil_gui: 7,
        stream_seq: 0,
        instance: 'inst-1',
        session: null,
        allowed: {
          start: { ok: true, reason: null, message: null },
          stop: { ok: false, reason: 'not-running', message: 'not running' },
          force: { ok: false, reason: 'not-running', message: 'not running' },
          save: { ok: true, reason: null, message: null, caution: null },
        },
        replay: null,
        runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      });
      sock.send({ type: 'synced', stream_seq: 0, run_id: null, last_seq: null });
      await vi.advanceTimersByTimeAsync(BATCH_MS);

      const startP = client.startCanMonitor(
        { registry_uri: ':8500', networks: ['CAN1'] },
        { waitReady: true, readyTimeoutMs: 5000 },
      );
      const startReq = http.expectOne('api/can-monitor');
      expect(startReq.request.body).toEqual({
        registry_uri: 'silkit://127.0.0.1:8500',
        networks: ['CAN1'],
      });
      startReq.flush({
        instance: 'inst-1',
        monitor: {
          id: 'can-monitor-2',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: null,
          state: 'connecting',
          error: null,
          can: makeCanSummary('waiting'),
        },
      });
      await Promise.resolve();

      // Stale previous monitor ID 'can-monitor-1' does not resolve startP
      sock.send({
        type: 'can_status',
        stream_seq: 2,
        run_id: 'can-monitor-1',
        can: makeCanSummary('recording'),
        monitor: {
          id: 'can-monitor-1',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: null,
          state: 'recording',
          error: null,
        },
      });
      vi.advanceTimersByTime(BATCH_MS);

      // Matching monitor ID transitions to recording -> resolves!
      sock.send({
        type: 'can_status',
        stream_seq: 3,
        run_id: 'can-monitor-2',
        can: makeCanSummary('recording'),
        monitor: {
          id: 'can-monitor-2',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: null,
          state: 'recording',
          error: null,
        },
      });
      vi.advanceTimersByTime(BATCH_MS);
      const readyRes = await startP;
      expect(readyRes.monitor?.id).toBe('can-monitor-2');
      expect(readyRes.monitor?.state).toBe('recording');

      // 3. waitCanMonitorReady over HTTP-only fallback polls GET api/can-monitor and rejects immediately on 'failed' state
      const httpOnlyClient = createClient({
        baseUrl: 'http://127.0.0.1:8765/',
        token: 'secret',
        http: http.transport,
      });
      const failWait = httpOnlyClient.waitCanMonitorReady({ timeoutMs: 2000 });
      const failOutcome = failWait.catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(0);
      http.expectOne('api/can-monitor').flush({
        instance: 'inst-1',
        monitor: {
          id: 'can-monitor-3',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: null,
          state: 'failed',
          error: 'registry connection refused',
          can: makeCanSummary('ended'),
        },
      });
      const failErr = await failOutcome;
      expect(failErr).toBeInstanceOf(Error);
      expect((failErr as Error).message).toMatch(/registry connection refused/);

      // 4. waitCanMonitorReady times out cleanly when monitor stays 'connecting'
      const timeoutWait = httpOnlyClient.waitCanMonitorReady({ timeoutMs: 100 });
      const timeoutOutcome = timeoutWait.catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(0);
      http.expectOne('api/can-monitor').flush({
        instance: 'inst-1',
        monitor: {
          id: 'can-monitor-4',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: null,
          state: 'connecting',
          error: null,
          can: makeCanSummary('waiting'),
        },
      });
      await vi.advanceTimersByTimeAsync(50);
      http.expectOne('api/can-monitor').flush({
        instance: 'inst-1',
        monitor: {
          id: 'can-monitor-4',
          registry_uri: 'silkit://127.0.0.1:8500',
          networks: ['CAN1'],
          participant_name: null,
          state: 'connecting',
          error: null,
          can: makeCanSummary('waiting'),
        },
      });
      await vi.advanceTimersByTimeAsync(60);
      const timeoutErr = await timeoutOutcome;
      expect(timeoutErr).toBeInstanceOf(Error);
      expect((timeoutErr as Error).message).toMatch(/timed out after 100 ms/);

      // 5. Finding B3 regression: startCanMonitor({ waitReady: true, readyTimeoutMs }) validates timeout BEFORE POST api/can-monitor
      for (const badTimeout of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(
          httpOnlyClient.startCanMonitor(
            { registry_uri: ':8500', networks: ['CAN1'] },
            { waitReady: true, readyTimeoutMs: badTimeout },
          ),
        ).rejects.toMatchObject({ code: 'invalid-argument', outcome: 'refused' });
        http.expectNone('api/can-monitor');
      }
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        httpOnlyClient.startCanMonitor(
          { registry_uri: ':8500', networks: ['CAN1'] },
          { waitReady: true, signal: preAborted.signal },
        ),
      ).rejects.toMatchObject({ code: 'aborted' });
      http.expectNone('api/can-monitor');

      httpOnlyClient.close();

      client.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
