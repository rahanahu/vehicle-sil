import { HttpError, HttpOutcome, fetchTransport } from './http';
import { webSocketUrl } from './urls';

describe('HttpError.code', () => {
  it('returns problem.code when a server problem is attached', () => {
    const direct = new HttpError(409, 'Conflict', {
      code: 'parameter-locked',
      message: 'Parameters cannot be changed after step 0.',
    });
    expect(direct.code).toBe('parameter-locked');

    const parsed = HttpError.from(400, 'Bad Request', {
      error: { code: 'bad-value', message: 'Invalid value.' },
    });
    expect(parsed.code).toBe('bad-value');
  });

  it('returns undefined when problem is null', () => {
    expect(new HttpError(500, 'Internal Server Error', null).code).toBeUndefined();
    expect(HttpError.from(502, 'Bad Gateway', 'down').code).toBeUndefined();
    expect(HttpError.noAnswer('POST', 'api/write', 5000).code).toBeUndefined();
  });
});

describe('HttpError.detail', () => {
  it('returns problem.detail when present', () => {
    const direct = new HttpError(422, 'Unprocessable Entity', {
      code: 'invalid-codec',
      message: 'Invalid codec.',
      detail: { reason: 'invalid-yaml', filename: 'bad.yaml' },
    });
    expect(direct.detail).toEqual({ reason: 'invalid-yaml', filename: 'bad.yaml' });

    const parsed = HttpError.from(409, 'Conflict', {
      error: {
        code: 'codec-conflict',
        message: 'Conflict.',
        detail: { conflicts: [{ network: 'CAN1' }] },
      },
    });
    expect(parsed.detail).toEqual({ conflicts: [{ network: 'CAN1' }] });
  });

  it('returns undefined when detail is omitted or problem is null', () => {
    expect(
      new HttpError(400, 'Bad Request', {
        code: 'bad-value',
        message: 'Invalid value.',
      }).detail,
    ).toBeUndefined();
    expect(
      HttpError.from(400, 'Bad Request', {
        error: { code: 'bad-value', message: 'Invalid value.' },
      }).detail,
    ).toBeUndefined();
    expect(new HttpError(500, 'Internal Server Error', null).detail).toBeUndefined();
    expect(HttpError.from(502, 'Bad Gateway', 'down').detail).toBeUndefined();
    expect(HttpError.noAnswer('POST', 'api/write', 5000).detail).toBeUndefined();
  });
});

describe('webSocketUrl', () => {
  it('resolves against the base href and switches the scheme', () => {
    expect(webSocketUrl('http://127.0.0.1:8765/', 'ws')).toBe('ws://127.0.0.1:8765/ws');
    expect(webSocketUrl('https://example.test/gui/', 'ws')).toBe('wss://example.test/gui/ws');
    expect(webSocketUrl('http://127.0.0.1:8765/gui/smoke', 'ws')).toBe(
      'ws://127.0.0.1:8765/gui/ws',
    );
  });
});

describe('fetchTransport unresponsive fetch hardening', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('settles immediately on caller signal abort even when custom fetch ignores init.signal', () => {
    let signalSeen: AbortSignal | null | undefined;
    const transport = fetchTransport({
      baseUrl: 'http://127.0.0.1:1/',
      fetch: ((_input, init) => {
        signalSeen = init?.signal;
        return new Promise<Response>(() => undefined);
      }) as typeof fetch,
    });
    const ac = new AbortController();
    const outcomes: HttpOutcome[] = [];
    transport({ method: 'GET', path: 'api/app', signal: ac.signal }, (o) => outcomes.push(o));
    expect(outcomes).toHaveLength(0);

    ac.abort();
    expect(signalSeen?.aborted).toBe(true);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: expect.objectContaining({ status: 0, statusText: 'aborted', timedOut: false }),
    });
  });

  it('settles immediately on timeout even when custom fetch ignores init.signal', () => {
    vi.useFakeTimers();
    let signalSeen: AbortSignal | null | undefined;
    const transport = fetchTransport({
      baseUrl: 'http://127.0.0.1:1/',
      fetch: ((_input, init) => {
        signalSeen = init?.signal;
        return new Promise<Response>(() => undefined);
      }) as typeof fetch,
    });
    const outcomes: HttpOutcome[] = [];
    transport({ method: 'POST', path: 'api/time', body: {}, timeoutMs: 250 }, (o) =>
      outcomes.push(o),
    );
    expect(outcomes).toHaveLength(0);

    vi.advanceTimersByTime(250);
    expect(signalSeen?.aborted).toBe(true);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: expect.objectContaining({ status: 0, timedOut: true }),
    });
  });

  it('Finding 3: structural AbortSignal Case B1 and B2 emit 0 fetch calls, avoid TDZ ReferenceError, and clean up listeners/timers', () => {
    vi.useFakeTimers();

    // Case B1: addEventListener aborts backing controller before registering
    let fetchCallsB1 = 0;
    const transportB1 = fetchTransport({
      baseUrl: 'http://127.0.0.1:1/',
      fetch: (() => {
        fetchCallsB1 += 1;
        return new Promise<Response>(() => undefined);
      }) as typeof fetch,
    });
    const backing = new AbortController();
    let activeB1 = 0;
    const setB1 = new Set<EventListenerOrEventListenerObject>();
    const sigB1 = {
      get aborted() {
        return backing.signal.aborted;
      },
      get reason() {
        return backing.signal.reason;
      },
      addEventListener: (
        type: string,
        listener: EventListenerOrEventListenerObject,
        opts?: AddEventListenerOptions,
      ) => {
        backing.abort();
        setB1.add(listener);
        activeB1 += 1;
        backing.signal.addEventListener(type, listener, opts);
      },
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        if (setB1.delete(listener)) activeB1 -= 1;
        backing.signal.removeEventListener(type, listener);
      },
    } as unknown as AbortSignal;

    const outcomesB1: HttpOutcome[] = [];
    transportB1({ method: 'GET', path: 'api/app', signal: sigB1, timeoutMs: 250 }, (o) =>
      outcomesB1.push(o),
    );
    expect(fetchCallsB1).toBe(0);
    expect(activeB1).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(outcomesB1).toHaveLength(1);
    expect(outcomesB1[0]).toMatchObject({
      ok: false,
      error: expect.objectContaining({ status: 0, statusText: 'aborted', timedOut: false }),
    });

    // Case B2: addEventListener sets aborted=true and invokes onAbort synchronously (no TDZ ReferenceError!)
    let fetchCallsB2 = 0;
    const transportB2 = fetchTransport({
      baseUrl: 'http://127.0.0.1:1/',
      fetch: (() => {
        fetchCallsB2 += 1;
        return new Promise<Response>(() => undefined);
      }) as typeof fetch,
    });
    let abortedB2 = false;
    let activeB2 = 0;
    const setB2 = new Set<() => void>();
    const sigB2 = {
      get aborted() {
        return abortedB2;
      },
      reason: undefined,
      addEventListener: (_type: string, listener: () => void) => {
        abortedB2 = true;
        setB2.add(listener);
        activeB2 += 1;
        listener();
      },
      removeEventListener: (_type: string, listener: () => void) => {
        if (setB2.delete(listener)) activeB2 -= 1;
      },
    } as unknown as AbortSignal;

    const outcomesB2: HttpOutcome[] = [];
    expect(() =>
      transportB2({ method: 'GET', path: 'api/app', signal: sigB2, timeoutMs: 250 }, (o) =>
        outcomesB2.push(o),
      ),
    ).not.toThrow();
    expect(fetchCallsB2).toBe(0);
    expect(activeB2).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(outcomesB2).toHaveLength(1);
    expect(outcomesB2[0]).toMatchObject({
      ok: false,
      error: expect.objectContaining({ status: 0, statusText: 'aborted', timedOut: false }),
    });
  });
});
