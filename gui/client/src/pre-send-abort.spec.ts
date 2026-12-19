// A signal that is already aborted when exportCan, decodeCanBatch or front.timeline() is called sends nothing, so the
// failure is `refused`; an abort after the request went out leaves the server's action `unknown`. Drives the public
// entrypoints over the real fetch transport and counts every fetch call, whatever the state of its signal.
import { ActionError, createFront, type Front } from './index';
import { decodeCanBatch, exportCan } from './can-public';

const baseUrl = 'http://127.0.0.1:8765/';

interface Case {
  readonly name: string;
  readonly call: string;
  readonly run: (front: Front, signal: AbortSignal) => Promise<unknown>;
}

const CASES: readonly Case[] = [
  {
    name: 'exportCan',
    call: 'POST /api/runs/1/can/exports',
    run: (front, signal) => exportCan(front, '1', { format: 'asc' }, { signal }),
  },
  {
    name: 'decodeCanBatch',
    call: 'POST /api/can-codecs/decode-batch',
    run: (front, signal) => decodeCanBatch(front, { items: [] }, { signal }),
  },
  {
    name: 'front.timeline',
    call: 'GET /api/timeline/1',
    run: (front, signal) => front.timeline({ runId: '1', signal }),
  },
];

const originalFetch = globalThis.fetch;
let calls: string[];
// Resolves when fetch has been called: the request has left the client
let dispatched: Promise<void>;

beforeEach(() => {
  calls = [];
  let markDispatched!: () => void;
  dispatched = new Promise((resolve) => {
    markDispatched = resolve;
  });
  // Like fetch: never answers by itself and rejects with AbortError when its signal aborts
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
    markDispatched();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(new DOMException('aborted', 'AbortError'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('an aborted signal before and after sending', () => {
  for (const c of CASES) {
    it(`${c.name}: already aborted sends nothing and is refused`, async () => {
      const front = createFront({ baseUrl, autoConnect: false, token: 'tok' });
      try {
        const problem = front.status.get().problem;
        const ac = new AbortController();
        ac.abort();
        const error = await c.run(front, ac.signal).then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(ActionError);
        expect(error).toMatchObject({ code: 'aborted', outcome: 'refused' });
        expect(calls).toEqual([]);
        expect(front.status.get().problem).toBe(problem);

        // The next call on the same Front still sends
        const next = new AbortController();
        const pending = c.run(front, next.signal).catch((e: unknown) => e);
        await dispatched;
        expect(calls).toEqual([c.call]);
        next.abort();
        await pending;
      } finally {
        front.close();
      }
    });

    it(`${c.name}: aborted after sending leaves the outcome unknown`, async () => {
      const front = createFront({ baseUrl, autoConnect: false, token: 'tok' });
      try {
        const problem = front.status.get().problem;
        const ac = new AbortController();
        const pending = c.run(front, ac.signal).then(
          () => null,
          (e: unknown) => e,
        );
        await dispatched;
        expect(calls).toEqual([c.call]);
        ac.abort();
        const error = await pending;
        expect(error).toBeInstanceOf(ActionError);
        expect(error).toMatchObject({ code: 'aborted', outcome: 'unknown' });
        expect(calls).toEqual([c.call]);
        expect(front.status.get().problem).toBe(problem);
      } finally {
        front.close();
      }
    });
  }
});
