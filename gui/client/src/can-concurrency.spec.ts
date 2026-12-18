import type { AbortSignalLike } from './abort-signal';
import {
  CAN_SUPERSEDED_ABORT,
  CanSupersededAbortError,
  MAX_CONCURRENT_CAN_QUERIES,
  createCanConcurrencyGate,
  isCanSupersededAbort,
} from './can-concurrency';
import { createCanQueryController, type CanQueryClient } from './can-query';
import { makeRetention } from './can-query-test-helpers';
import { HttpError } from './http';
import type { CanBucketsResponse, CanLatestResponse, CanRunSummaryResponse } from './protocol';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('CanConcurrencyGate', () => {
  it('allows up to MAX_CONCURRENT_CAN_QUERIES (2) concurrently and supersedes oldest on 3rd', async () => {
    expect(MAX_CONCURRENT_CAN_QUERIES).toBe(2);
    const gate = createCanConcurrencyGate();

    const signals: AbortSignalLike[] = [];
    const defs = [deferred<string>(), deferred<string>(), deferred<string>()];

    const p1 = gate.run((sig) => {
      signals.push(sig);
      sig.addEventListener('abort', () => defs[0].reject(sig.reason), { once: true });
      return defs[0].promise;
    });
    const p2 = gate.run((sig) => {
      signals.push(sig);
      sig.addEventListener('abort', () => defs[1].reject(sig.reason), { once: true });
      return defs[1].promise;
    });

    expect(gate.activeCount).toBe(2);
    expect(signals[0].aborted).toBe(false);
    expect(signals[1].aborted).toBe(false);

    // Starting 3rd query immediately aborts query 1 with CAN_SUPERSEDED_ABORT, keeping query 2 alive.
    const p3 = gate.run((sig) => {
      signals.push(sig);
      return defs[2].promise;
    });

    expect(signals[0].aborted).toBe(true);
    expect(signals[0].reason).toBe(CAN_SUPERSEDED_ABORT);
    expect(signals[1].aborted).toBe(false);
    expect(signals[2].aborted).toBe(false);
    expect(gate.activeCount).toBe(2);

    const err1 = await p1.catch((e: unknown) => e);
    expect(isCanSupersededAbort(err1)).toBe(true);

    defs[1].resolve('two');
    defs[2].resolve('three');
    await expect(p2).resolves.toBe('two');
    await expect(p3).resolves.toBe('three');
    expect(gate.activeCount).toBe(0);
  });

  it('distinguishes caller abort from internal supersession and does not evict when caller signal is already aborted', async () => {
    const gate = createCanConcurrencyGate(2);
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const callerAc = new AbortController();

    const p1 = gate.run((sig) => {
      sig.addEventListener('abort', () => d1.reject(new HttpError(0, 'aborted', null)), {
        once: true,
      });
      return d1.promise;
    }, callerAc.signal);

    let s2!: AbortSignalLike;
    const p2 = gate.run((sig) => {
      s2 = sig;
      return d2.promise;
    });

    // An already-aborted 3rd request must fail immediately without superseding p1 or p2.
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('Pre-aborted', 'AbortError'));
    await expect(gate.run(async () => 'never', preAborted.signal)).rejects.toThrow();
    expect(gate.activeCount).toBe(2);
    expect(s2.aborted).toBe(false);

    // Aborting callerAc must reject p1 with non-superseded abort error.
    callerAc.abort(new DOMException('Caller cancelled', 'AbortError'));
    const err = await p1.catch((e: unknown) => e);
    expect(isCanSupersededAbort(err)).toBe(false);
    expect(err).toBeInstanceOf(HttpError);

    d2.resolve('ok');
    await expect(p2).resolves.toBe('ok');
    expect(gate.activeCount).toBe(0);
  });

  it('cleans up caller AbortSignal listeners on settle without leaking', async () => {
    const gate = createCanConcurrencyGate(2);
    let addCalls = 0;
    let removeCalls = 0;
    const realAc = new AbortController();
    const trackedSignal = {
      get aborted() {
        return realAc.signal.aborted;
      },
      get reason() {
        return realAc.signal.reason;
      },
      addEventListener: (...args: Parameters<AbortSignal['addEventListener']>) => {
        addCalls += 1;
        return realAc.signal.addEventListener(...args);
      },
      removeEventListener: (...args: Parameters<AbortSignal['removeEventListener']>) => {
        removeCalls += 1;
        return realAc.signal.removeEventListener(...args);
      },
      dispatchEvent: realAc.signal.dispatchEvent.bind(realAc.signal),
      onabort: null,
      throwIfAborted: realAc.signal.throwIfAborted.bind(realAc.signal),
    } as AbortSignal;

    await gate.run(async () => 'done', trackedSignal);
    await gate.run(async () => 'done2', trackedSignal);
    expect(addCalls).toBe(2);
    expect(removeCalls).toBe(2);
  });

  it('old-owner-release: superseded query ignoring abort and settling late does not affect activeCount or newer queries', async () => {
    const gate = createCanConcurrencyGate(2);
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const d3 = deferred<string>();
    const d4 = deferred<string>();

    // Query #1 ignores abort completely and will resolve late after query #3 occupies its slot.
    let s1!: AbortSignalLike;
    let s2!: AbortSignalLike;
    let s3!: AbortSignalLike;
    const p1 = gate.run((sig) => {
      s1 = sig;
      return d1.promise;
    });
    const p2 = gate.run((sig) => {
      s2 = sig;
      return d2.promise;
    });
    const p3 = gate.run((sig) => {
      s3 = sig;
      return d3.promise;
    });

    expect(s1.aborted).toBe(true);
    expect(s2.aborted).toBe(false);
    expect(s3.aborted).toBe(false);
    expect(gate.activeCount).toBe(2);

    // Superseded query #1 settles immediately with CanSupersededAbortError; late resolution must be
    // swallowed (zero stale data) and must not alter activeCount or evict #2/#3.
    await expect(p1).rejects.toBeInstanceOf(CanSupersededAbortError);
    d1.resolve('late-one');
    expect(gate.activeCount).toBe(2);
    expect(s2.aborted).toBe(false);
    expect(s3.aborted).toBe(false);

    // Query #4 supersedes #2 (which also ignores abort and rejects late).
    const p4 = gate.run(() => d4.promise);
    expect(s2.aborted).toBe(true);
    expect(s3.aborted).toBe(false);
    expect(gate.activeCount).toBe(2);

    await expect(p2).rejects.toBeInstanceOf(CanSupersededAbortError);
    d2.reject(new HttpError(0, 'aborted', null));
    expect(gate.activeCount).toBe(2);
    expect(s3.aborted).toBe(false);

    d3.resolve('three');
    d4.resolve('four');
    await expect(p3).resolves.toBe('three');
    await expect(p4).resolves.toBe('four');
    expect(gate.activeCount).toBe(0);
  });

  it('B4: unresponsive transport settles immediately on supersession and caller abort, frees slot immediately, and swallows late 200', async () => {
    const gate = createCanConcurrencyGate(2);
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const d3 = deferred<string>();
    const d4 = deferred<string>();

    // 1. Caller abort on unresponsive transport frees slot immediately and settles without waiting for fn
    const callerAc = new AbortController();
    let s1!: AbortSignalLike;
    let s2!: AbortSignalLike;
    const p1 = gate.run((sig) => {
      s1 = sig;
      return d1.promise;
    }, callerAc.signal);
    const p2 = gate.run((sig) => {
      s2 = sig;
      return d2.promise;
    });
    expect(gate.activeCount).toBe(2);

    callerAc.abort(new DOMException('Caller gave up', 'AbortError'));
    // Slot must be freed synchronously so starting p3 does NOT supersede p2!
    expect(s1.aborted).toBe(true);
    expect(gate.activeCount).toBe(1);
    const p3 = gate.run(() => d3.promise);
    expect(s2.aborted).toBe(false);
    expect(gate.activeCount).toBe(2);

    const err1 = await p1.catch((e: unknown) => e);
    expect(isCanSupersededAbort(err1)).toBe(false);
    expect(err1).toBeInstanceOf(Error);
    // Late 200 resolution from unresponsive transport must be swallowed
    d1.resolve('stale-200-caller');

    // 2. Supersession on unresponsive transport settles immediately with CanSupersededAbortError
    const p4 = gate.run(() => d4.promise);
    expect(s2.aborted).toBe(true);
    await expect(p2).rejects.toBeInstanceOf(CanSupersededAbortError);
    // Late 200 / rejection after supersession must be swallowed cleanly
    d2.resolve('stale-200-superseded');

    d3.resolve('ok-3');
    d4.resolve('ok-4');
    await expect(p3).resolves.toBe('ok-3');
    await expect(p4).resolves.toBe('ok-4');
    expect(gate.activeCount).toBe(0);
  });

  it('CanQueryController silently discards superseded queries while surfacing real HTTP errors', async () => {
    const latestPending: {
      resolve: (v: CanLatestResponse) => void;
      reject: (e: unknown) => void;
    }[] = [];
    const bucketsPending: {
      resolve: (v: CanBucketsResponse) => void;
      reject: (e: unknown) => void;
    }[] = [];
    const summaryPending: {
      resolve: (v: CanRunSummaryResponse) => void;
      reject: (e: unknown) => void;
    }[] = [];

    const client: CanQueryClient = {
      getCanSummary: (_runId, options) =>
        new Promise<CanRunSummaryResponse>((resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new CanSupersededAbortError()), {
            once: true,
          });
          summaryPending.push({ resolve, reject });
        }),
      getCanBuckets: (_runId, _params, options) =>
        new Promise<CanBucketsResponse>((resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new CanSupersededAbortError()), {
            once: true,
          });
          bucketsPending.push({ resolve, reject });
        }),
      queryCanFrames: () => {
        throw new Error('unused');
      },
      getCanLatest: (_runId, options) =>
        new Promise<CanLatestResponse>((resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new CanSupersededAbortError()), {
            once: true,
          });
          latestPending.push({ resolve, reject });
        }),
    };

    const ctrl = createCanQueryController(client);
    ctrl.setRun('run-1');

    // Start 3 distinct REST queries concurrently -> gate (limit=2) supersedes oldest (`summary`).
    const pSum = ctrl.refreshSummary();
    const pLatest = ctrl.loadLatest();
    const pBuckets = ctrl.loadBuckets();

    expect(summaryPending).toHaveLength(1);
    expect(latestPending).toHaveLength(1);
    expect(bucketsPending).toHaveLength(1);

    latestPending[0].resolve({
      retention: makeRetention(),
      entries: [],
      overflow: 0,
    });
    bucketsPending[0].resolve({
      retention: makeRetention(),
      from_ns: 0n,
      to_ns: 0n,
      from_ms: 0,
      to_ms: 0,
      buckets: [],
      approximate: false,
      complete: true,
      cursor_seq: null,
    });

    await Promise.all([pSum, pLatest, pBuckets]);
    expect(ctrl.state().error).toBeNull();
    expect(ctrl.state().latestError).toBeNull();

    // Real server error on loadLatest DOES populate latestError.
    const pLatestErr = ctrl.loadLatest();
    latestPending[1].reject(
      new HttpError(500, 'Internal Server Error', { code: 'server-error', message: 'boom' }),
    );
    await pLatestErr;
    expect(ctrl.state().latestError).toBe('boom');
  });

  it('Finding 3: structural AbortSignal Case B1 and B2 in addEventListener emit 0 fn calls, keep activeCount === 0, and clean up listeners', async () => {
    const gate = createCanConcurrencyGate(2);

    // Case B1: addEventListener aborts backing controller before registering listener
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
        backing.abort(new DOMException('aborted in addEventListener', 'AbortError'));
        setB1.add(listener);
        activeB1 += 1;
        backing.signal.addEventListener(type, listener, opts);
      },
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        if (setB1.delete(listener)) activeB1 -= 1;
        backing.signal.removeEventListener(type, listener);
      },
    } as unknown as AbortSignal;

    let fnCallsB1 = 0;
    await expect(
      gate.run(async () => {
        fnCallsB1 += 1;
        return 'never';
      }, sigB1),
    ).rejects.toThrow();
    expect(fnCallsB1).toBe(0);
    expect(gate.activeCount).toBe(0);
    expect(activeB1).toBe(0);

    // Case B2: addEventListener sets aborted=true and invokes listener synchronously
    let abortedB2 = false;
    let activeB2 = 0;
    const setB2 = new Set<() => void>();
    const sigB2 = {
      get aborted() {
        return abortedB2;
      },
      reason: new DOMException('sync abort', 'AbortError'),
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

    let fnCallsB2 = 0;
    await expect(
      gate.run(async () => {
        fnCallsB2 += 1;
        return 'never';
      }, sigB2),
    ).rejects.toThrow();
    expect(fnCallsB2).toBe(0);
    expect(gate.activeCount).toBe(0);
    expect(activeB2).toBe(0);
  });

  it('B4a: Case B1, B2, and C signals on Q3 emit 0 fn calls and NEVER evict or abort active Q1/Q2', async () => {
    const gate = createCanConcurrencyGate(2);
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    let s1!: AbortSignalLike;
    let s2!: AbortSignalLike;

    const p1 = gate.run((sig) => {
      s1 = sig;
      return d1.promise;
    });
    const p2 = gate.run((sig) => {
      s2 = sig;
      return d2.promise;
    });
    expect(gate.activeCount).toBe(2);

    // Case B1 on Q3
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
        backing.abort(new DOMException('Q3 Case B1', 'AbortError'));
        setB1.add(listener);
        activeB1 += 1;
        backing.signal.addEventListener(type, listener, opts);
      },
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        if (setB1.delete(listener)) activeB1 -= 1;
        backing.signal.removeEventListener(type, listener);
      },
    } as unknown as AbortSignal;

    let fnCalls = 0;
    await expect(
      gate.run(async () => {
        fnCalls += 1;
        return 'never';
      }, sigB1),
    ).rejects.toThrow();
    expect(fnCalls).toBe(0);
    expect(activeB1).toBe(0);
    expect(gate.activeCount).toBe(2);
    expect(s1.aborted).toBe(false);
    expect(s2.aborted).toBe(false);

    // Case B2 on Q3
    let abortedB2 = false;
    let activeB2 = 0;
    const setB2 = new Set<() => void>();
    const sigB2 = {
      get aborted() {
        return abortedB2;
      },
      reason: new DOMException('Q3 Case B2', 'AbortError'),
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

    await expect(
      gate.run(async () => {
        fnCalls += 1;
        return 'never';
      }, sigB2),
    ).rejects.toThrow();
    expect(fnCalls).toBe(0);
    expect(activeB2).toBe(0);
    expect(gate.activeCount).toBe(2);
    expect(s1.aborted).toBe(false);
    expect(s2.aborted).toBe(false);

    // Case C on Q3 (throwing addEventListener)
    const boom = new Error('Q3 Case C addEventListener boom');
    const sigC = {
      aborted: false,
      reason: undefined,
      addEventListener: () => {
        throw boom;
      },
      removeEventListener: () => undefined,
    } as unknown as AbortSignal;

    await expect(
      gate.run(async () => {
        fnCalls += 1;
        return 'never';
      }, sigC),
    ).rejects.toBe(boom);
    expect(fnCalls).toBe(0);
    expect(gate.activeCount).toBe(2);
    expect(s1.aborted).toBe(false);
    expect(s2.aborted).toBe(false);

    d1.resolve('one');
    d2.resolve('two');
    await expect(p1).resolves.toBe('one');
    await expect(p2).resolves.toBe('two');
    expect(gate.activeCount).toBe(0);
  });

  it('B4b: re-entrant gate.run() inside Q2 addEventListener never overflows activeCount above limit', async () => {
    const gate = createCanConcurrencyGate(2);
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const d3 = deferred<string>();
    let s1!: AbortSignalLike;
    let s2!: AbortSignalLike;
    let s3!: AbortSignalLike;
    let maxObservedActive = 0;
    const recordActive = () => {
      if (gate.activeCount > maxObservedActive) maxObservedActive = gate.activeCount;
    };

    const p1 = gate.run((sig) => {
      s1 = sig;
      recordActive();
      return d1.promise;
    });
    expect(gate.activeCount).toBe(1);

    let p3!: Promise<string>;
    const sigReentrant = {
      aborted: false,
      reason: undefined,
      addEventListener: () => {
        p3 = gate.run((sig) => {
          s3 = sig;
          recordActive();
          return d3.promise;
        });
        recordActive();
      },
      removeEventListener: () => undefined,
    } as unknown as AbortSignal;

    const p2 = gate.run((sig) => {
      s2 = sig;
      recordActive();
      return d2.promise;
    }, sigReentrant);
    recordActive();

    expect(maxObservedActive).toBeLessThanOrEqual(2);
    expect(gate.activeCount).toBe(2);
    expect(s1.aborted).toBe(true);
    expect(s2.aborted).toBe(false);
    expect(s3.aborted).toBe(false);

    await expect(p1).rejects.toBeInstanceOf(CanSupersededAbortError);
    d2.resolve('two');
    d3.resolve('three');
    await expect(p2).resolves.toBe('two');
    await expect(p3).resolves.toBe('three');
    expect(gate.activeCount).toBe(0);
  });
});
