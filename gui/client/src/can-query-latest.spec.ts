import { CanQueryClient, createCanQueryController } from './can-query';
import { makeQueryItem, makeRetention } from './can-query-test-helpers';
import { createClient } from './client';
import { HttpError, HttpTransport } from './http';
import { CanLatestResponse, buildCanLatestPath, readCanLatest } from './protocol';

describe('createCanQueryController — latest summary and coalescing', () => {
  it('loads server /can/latest entries with byte-diff flags and resets them on setRun(null)', async () => {
    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        throw new Error('unused');
      },
      async getCanLatest(runId) {
        expect(runId).toBe('run-latest-1');
        return {
          retention: makeRetention({ total_frames: 25_000, retained_frames: 25_000 }),
          entries: [
            {
              latest: {
                ...makeQueryItem(500, 50.0),
                network: 'CAN0',
                id: 0x180,
                id_hex: '0x180',
                extended: false,
                j1939: null,
                dlc: 2,
                data: '18F4',
              },
              prev_data: '1800',
              count: 251,
              last_interval_ms: 0.2,
              last_at_ms: 50.0,
            },
            {
              latest: {
                ...makeQueryItem(25_000, 2500.0),
                network: 'CAN0',
                id: 0x777,
                id_hex: '0x777',
                extended: false,
                j1939: null,
                dlc: 2,
                data: 'BEEF',
              },
              prev_data: null,
              count: 1,
              last_interval_ms: null,
              last_at_ms: 2500.0,
            },
          ],
          overflow: 3,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-latest-1');
    const resp = await ctrl.loadLatest();
    expect(resp).not.toBeNull();
    const st = ctrl.state();
    expect(st.latestLoading).toBe(false);
    expect(st.latestLoaded).toBe(true);
    expect(st.latestError).toBeNull();
    expect(st.latestOverflow).toBe(3);
    expect(st.latestEntries).toHaveLength(2);
    expect(st.latestEntries[0]).toMatchObject({
      count: 251,
      prevDataHex: '1800',
      prevDataSpaced: '18 00',
      changedBytes: [false, true],
      lengthChanged: false,
      hasChanges: true,
      lastIntervalMs: 0.2,
      lastAtMs: 50.0,
    });
    expect(st.latestEntries[1]).toMatchObject({
      count: 1,
      prevDataHex: null,
      prevDataSpaced: null,
      changedBytes: [false, false],
      lengthChanged: false,
      hasChanges: false,
    });

    ctrl.setRun(null);
    expect(ctrl.state().latestEntries).toEqual([]);
    expect(ctrl.state().latestOverflow).toBe(0);
    expect(ctrl.state().latestLoaded).toBe(false);
    expect(ctrl.state().latestError).toBeNull();
    ctrl.dispose();
  });

  it('deduplicates concurrent in-flight loadLatest calls, surfaces errors cleanly, and discards stale responses on run switch', async () => {
    let calls = 0;
    const resolvers: {
      runId: string;
      resolve: (value: CanLatestResponse) => void;
      reject: (err: unknown) => void;
    }[] = [];

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        throw new Error('unused');
      },
      getCanLatest(runId) {
        calls += 1;
        return new Promise<CanLatestResponse>((resolve, reject) => {
          resolvers.push({ runId, resolve, reject });
        });
      },
    };

    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-1');

    // Concurrent calls on the same run share a single in-flight request.
    const p1 = ctrl.loadLatest();
    const p2 = ctrl.loadLatest();
    expect(calls).toBe(1);
    expect(ctrl.state().latestLoading).toBe(true);
    expect(ctrl.state().latestLoaded).toBe(false);
    expect(ctrl.state().latestError).toBeNull();

    // Reject -> sets latestError without touching frame error, allows subsequent retry.
    resolvers.shift()!.reject(new Error('backend unavailable'));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBeNull();
    expect(r2).toBeNull();
    expect(ctrl.state().latestLoading).toBe(false);
    expect(ctrl.state().latestLoaded).toBe(false);
    expect(ctrl.state().latestError).toBe('backend unavailable');
    expect(ctrl.state().error).toBeNull();

    // Retry while switching runs mid-flight: late response from run-1 must be discarded.
    const stalePromise = ctrl.loadLatest();
    expect(calls).toBe(2);
    expect(ctrl.state().latestLoading).toBe(true);
    expect(ctrl.state().latestError).toBeNull();
    const run1Req = resolvers.shift()!;
    expect(run1Req.runId).toBe('run-1');

    ctrl.setRun('run-2');
    expect(ctrl.state().runId).toBe('run-2');
    expect(ctrl.state().latestLoading).toBe(false);
    expect(ctrl.state().latestLoaded).toBe(false);
    expect(ctrl.state().latestEntries).toEqual([]);

    const run2Promise = ctrl.loadLatest();
    expect(calls).toBe(3);
    const run2Req = resolvers.shift()!;
    expect(run2Req.runId).toBe('run-2');

    // Even if run-1 resolves after switching to run-2 (ignoring AbortSignal), it must not pollute run-2.
    run1Req.resolve({
      retention: makeRetention({ total_frames: 10, retained_frames: 10 }),
      entries: [
        {
          latest: { ...makeQueryItem(1, 1.0), id: 0x111, id_hex: '0x111', data: 'AA' },
          prev_data: null,
          count: 1,
          last_interval_ms: null,
          last_at_ms: 1.0,
        },
      ],
      overflow: 0,
    });
    expect(await stalePromise).toBeNull();
    expect(ctrl.state().runId).toBe('run-2');
    expect(ctrl.state().latestLoading).toBe(true);
    expect(ctrl.state().latestLoaded).toBe(false);
    expect(ctrl.state().latestEntries).toEqual([]);

    run2Req.resolve({
      retention: makeRetention({ total_frames: 20, retained_frames: 20 }),
      entries: [
        {
          latest: { ...makeQueryItem(2, 2.0), id: 0x222, id_hex: '0x222', data: 'BB' },
          prev_data: null,
          count: 5,
          last_interval_ms: 1.0,
          last_at_ms: 2.0,
        },
      ],
      overflow: 0,
    });
    expect(await run2Promise).not.toBeNull();
    expect(ctrl.state().latestLoading).toBe(false);
    expect(ctrl.state().latestLoaded).toBe(true);
    expect(ctrl.state().latestError).toBeNull();
    expect(ctrl.state().latestEntries.map((e) => e.latestFrame.id)).toEqual([0x222]);
    ctrl.dispose();
  });

  it('clears latestLoading on non-superseded AbortError/HttpError(aborted), discards stale run rejections, and guards re-entrant subscribers', async () => {
    // 1. Non-superseded AbortError and HttpError(0, 'aborted') must NOT wedge latestLoading=true.
    const abortErr = new Error('transport aborted');
    abortErr.name = 'AbortError';
    const failures: unknown[] = [abortErr, new HttpError(0, 'aborted', null)];
    let abortCalls = 0;

    const abortClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        throw new Error('unused');
      },
      async getCanLatest() {
        abortCalls += 1;
        const next = failures.shift();
        if (next) throw next;
        return {
          retention: makeRetention({ total_frames: 1, retained_frames: 1 }),
          entries: [
            {
              latest: { ...makeQueryItem(1, 1.0), id: 0x444, id_hex: '0x444', data: '11' },
              prev_data: null,
              count: 1,
              last_interval_ms: null,
              last_at_ms: 1.0,
            },
          ],
          overflow: 0,
        };
      },
    };

    const ctrl = createCanQueryController(abortClient);
    ctrl.setRun('run-abort');
    expect(await ctrl.loadLatest()).toBeNull();
    expect(ctrl.state().latestLoading).toBe(false);
    expect(ctrl.state().latestLoaded).toBe(false);
    expect(ctrl.state().latestError).toBe('transport aborted');

    expect(await ctrl.loadLatest()).toBeNull();
    expect(ctrl.state().latestLoading).toBe(false);
    expect(ctrl.state().latestLoaded).toBe(false);
    expect(ctrl.state().latestError).toContain('aborted');

    // Recovery on retry after external aborts.
    expect(await ctrl.loadLatest()).not.toBeNull();
    expect(abortCalls).toBe(3);
    expect(ctrl.state().latestLoading).toBe(false);
    expect(ctrl.state().latestLoaded).toBe(true);
    expect(ctrl.state().latestError).toBeNull();
    ctrl.dispose();

    // 2. Late stale rejection from an old run after run switch must not set latestError on the new run.
    const pending: {
      runId: string;
      resolve: (value: CanLatestResponse) => void;
      reject: (err: unknown) => void;
    }[] = [];
    const switchClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        throw new Error('unused');
      },
      getCanLatest(runId) {
        return new Promise<CanLatestResponse>((resolve, reject) => {
          pending.push({ runId, resolve, reject });
        });
      },
    };
    const ctrl2 = createCanQueryController(switchClient);
    ctrl2.setRun('run-old');
    const oldP = ctrl2.loadLatest();
    const oldReq = pending.shift()!;
    ctrl2.setRun('run-new');
    const newP = ctrl2.loadLatest();
    const newReq = pending.shift()!;

    oldReq.reject(new Error('old run 500'));
    expect(await oldP).toBeNull();
    expect(ctrl2.state().runId).toBe('run-new');
    expect(ctrl2.state().latestLoading).toBe(true);
    expect(ctrl2.state().latestError).toBeNull();

    newReq.resolve({
      retention: makeRetention({ total_frames: 1, retained_frames: 1 }),
      entries: [],
      overflow: 0,
    });
    expect(await newP).not.toBeNull();
    expect(ctrl2.state().latestLoaded).toBe(true);
    expect(ctrl2.state().latestError).toBeNull();
    ctrl2.dispose();

    // 3. Re-entrant subscriber calling loadLatest() or setRun() inside patch({ latestLoading: true })
    // must not invoke getCanLatest() twice or with a stale runId.
    const seenCalls: { runId: string; aborted: boolean }[] = [];
    const reentrantClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        throw new Error('unused');
      },
      async getCanLatest(runId, opts) {
        seenCalls.push({ runId, aborted: Boolean(opts?.signal?.aborted) });
        return {
          retention: makeRetention({ total_frames: 1, retained_frames: 1 }),
          entries: [],
          overflow: 0,
        };
      },
    };
    const ctrl3 = createCanQueryController(reentrantClient);
    ctrl3.setRun('run-1');
    let triggeredOnce = false;
    const unsub1 = ctrl3.subscribe((st) => {
      if (st.latestLoading && !triggeredOnce) {
        triggeredOnce = true;
        void ctrl3.loadLatest();
      }
    });
    await ctrl3.loadLatest();
    unsub1();
    expect(seenCalls).toEqual([{ runId: 'run-1', aborted: false }]);

    seenCalls.length = 0;
    ctrl3.setRun('run-a');
    let switchedOnce = false;
    const unsub2 = ctrl3.subscribe((st) => {
      if (st.latestLoading && !switchedOnce) {
        switchedOnce = true;
        ctrl3.setRun('run-b');
      }
    });
    expect(await ctrl3.loadLatest()).toBeNull();
    unsub2();
    expect(seenCalls).toEqual([]);
    expect(ctrl3.state().runId).toBe('run-b');
    ctrl3.dispose();
  });

  it('forwards maxKeys to getCanLatest / buildCanLatestPath and maps prev_dlc RTR DLC changes', async () => {
    expect(buildCanLatestPath('run-1')).toBe('api/runs/run-1/can/latest');
    expect(buildCanLatestPath('run-1', { max_keys: 256 })).toBe(
      'api/runs/run-1/can/latest?max_keys=256',
    );

    const parsed = readCanLatest({
      retention: makeRetention({ total_frames: 2, retained_frames: 2 }),
      entries: [
        {
          latest: {
            ...makeQueryItem(2, 15.0),
            network: 'CAN0',
            id: 0x321,
            id_hex: '0x321',
            extended: false,
            rtr: true,
            dlc: 8,
            data: '',
            j1939: null,
          },
          prev_data: '',
          prev_dlc: 4,
          count: 2,
          last_interval_ms: 5.0,
          last_at_ms: 15.0,
        },
      ],
      overflow: 0,
    });
    expect(parsed.entries[0].prev_dlc).toBe(4);

    const seenPaths: string[] = [];
    const http: HttpTransport = (req, done) => {
      seenPaths.push(req.path);
      done({ ok: true, body: parsed });
      return () => undefined;
    };
    const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', token: 't', http });
    const ctrl = createCanQueryController(client);
    ctrl.setRun('run-rtr');
    await ctrl.loadLatest({ maxKeys: 512 });
    expect(seenPaths).toEqual(['api/runs/run-rtr/can/latest?max_keys=512']);
    expect(ctrl.state().latestEntries).toHaveLength(1);
    expect(ctrl.state().latestEntries[0]).toMatchObject({
      count: 2,
      lengthChanged: true,
      hasChanges: true,
    });
    ctrl.dispose();
    client.close();
  });

  it('coalesces concurrent loadLatest for matching maxKeys and aborts in-flight call when maxKeys changes', async () => {
    const calls: {
      maxKeys: number | undefined;
      aborted: () => boolean;
      resolve: (n: number) => void;
    }[] = [];
    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      getCanLatest(_runId, options = {}) {
        return new Promise((resolve) => {
          calls.push({
            maxKeys: options.max_keys,
            aborted: () => Boolean(options.signal?.aborted),
            resolve: (overflow) =>
              resolve({
                retention: makeRetention({ total_frames: 10, retained_frames: 10 }),
                entries: [],
                overflow,
              }),
          });
        });
      },
    };

    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-maxkeys');

    // Same maxKeys (100) coalesces onto one in-flight request
    const pSame1 = ctrl.loadLatest({ maxKeys: 100 });
    const pSame2 = ctrl.loadLatest({ maxKeys: 100 });
    expect(calls).toHaveLength(1);
    expect(calls[0].maxKeys).toBe(100);
    calls[0].resolve(1);
    const [rSame1, rSame2] = await Promise.all([pSame1, pSame2]);
    expect(rSame1?.overflow).toBe(1);
    expect(rSame2?.overflow).toBe(1);

    // Differing maxKeys (100 -> 10) aborts the first request and resolves to the new maxKeys=10 response
    calls.length = 0;
    const pFirst = ctrl.loadLatest({ maxKeys: 100 });
    expect(calls).toHaveLength(1);
    expect(calls[0].aborted()).toBe(false);

    const pSecond = ctrl.loadLatest({ maxKeys: 10 });
    expect(calls).toHaveLength(2);
    expect(calls[0].aborted()).toBe(true);
    expect(calls[1].maxKeys).toBe(10);

    calls[0].resolve(99);
    calls[1].resolve(7);
    const [rFirst, rSecond] = await Promise.all([pFirst, pSecond]);
    expect(rFirst).toBeNull();
    expect(rSecond?.overflow).toBe(7);
    expect(ctrl.state().latestOverflow).toBe(7);

    ctrl.dispose();
  });
});
