import { CAN_FLAG_EXTENDED, CanFrame, CanSnapshot, createLazyCanFrame } from './can';
import { createCanRowDecodeCache } from './can-decode-cache';
import { CanQueryClient, CanQueryProgress, createCanQueryController } from './can-query';
import { queryItemToCanFrame } from './index';
import { createClient } from './client';
import { HttpError, HttpRequest, HttpTransport } from './http';
import {
  CanBucketsResponse,
  CanFramesQueryResponse,
  CanJ1939MessageDetailResponse,
  CanJ1939MessageItem,
  CanJ1939MessagesResponse,
  CanLatestResponse,
  CanQueryFrameItem,
  CanRetention,
  CanRunSummaryResponse,
  buildCanBucketsQueryPath,
  buildCanFramesQueryPath,
  buildCanJ1939MessageDetailPath,
  buildCanJ1939MessagesPath,
  buildCanLatestPath,
  buildCanSummaryPath,
  readCanBuckets,
  readCanFramesQuery,
  readCanJ1939MessageDetail,
  readCanJ1939Messages,
  readCanLatest,
  readCanRunSummary,
} from './protocol';

function makeRetention(overrides: Partial<CanRetention> = {}): CanRetention {
  return {
    available: true,
    recording: true,
    closed: false,
    clean_close: true,
    max_bytes: 67_108_864,
    retained_bytes: 131_072,
    chunk_count: 2,
    total_frames: 1_000,
    retained_frames: 1_000,
    dropped_frames: 0,
    untimed_dropped: 0,
    oldest_seq: 1,
    latest_seq: 1_000,
    oldest_at_ns: 0,
    latest_at_ns: 1_000_000_000,
    oldest_ms: 0,
    latest_ms: 1_000,
    ...overrides,
  };
}

function makeQueryItem(seq: number, atMs = seq * 1.0): CanQueryFrameItem {
  return {
    seq,
    at_ns: Math.round(atMs * 1_000_000),
    at_ms: atMs,
    network: 'J1939_CAN',
    id: 0x0cf00400,
    id_hex: '0x0CF00400',
    extended: true,
    dlc: 8,
    data: '0102030405060708',
    rtr: false,
    fd: false,
    j1939: {
      priority: 3,
      pgn: 0xf004,
      pgn_hex: '0xF004',
      sa: 0,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none',
      pdu1: false,
    },
  };
}

function makeSeedFrame(seq: number, atMs = seq * 1.0): CanFrame {
  return createLazyCanFrame(
    {
      seq,
      atMs,
      deltaMs: null,
      netIdx: 0,
      id: 0x0cf00400,
      flags: CAN_FLAG_EXTENDED,
      dlc: 8,
      dataHex: '0102030405060708',
    },
    ['J1939_CAN'],
  );
}

describe('queryItemToCanFrame', () => {
  it('converts a CanQueryFrameItem into a lazy bit-packed CanFrame across standard, extended, RTR, FD, and empty-network cases', () => {
    const ext = queryItemToCanFrame(makeQueryItem(42, 12.5));
    expect(ext.seq).toBe(42);
    expect(ext.atMs).toBe(12.5);
    expect(ext.deltaMs).toBeNull();
    expect(ext.network).toBe('J1939_CAN');
    expect(ext.id).toBe(0x0cf00400);
    expect(ext.idHex).toBe('0x0CF00400');
    expect(ext.extended).toBe(true);
    expect(ext.rtr).toBe(false);
    expect(ext.fd).toBe(false);
    expect(ext.dlc).toBe(8);
    expect(ext.dataHex).toBe('0102030405060708');
    expect(ext.dataSpaced).toBe('01 02 03 04 05 06 07 08');
    expect(ext.j1939?.pgn).toBe(0xf004);

    const stdRtrFd = queryItemToCanFrame(
      {
        ...makeQueryItem(7, 3.0),
        network: '',
        id: 0x123,
        id_hex: '0x123',
        extended: false,
        rtr: true,
        fd: true,
        dlc: 4,
        data: 'AABB',
        j1939: null,
      },
      { deltaMs: 1.5 },
    );
    expect(stdRtrFd.network).toBe('');
    expect(stdRtrFd.deltaMs).toBe(1.5);
    expect(stdRtrFd.idHex).toBe('0x123');
    expect(stdRtrFd.extended).toBe(false);
    expect(stdRtrFd.rtr).toBe(true);
    expect(stdRtrFd.fd).toBe(true);
    expect(stdRtrFd.j1939).toBeNull();

    const sharedTable = ['CAN0', 'CAN1'];
    const interned = queryItemToCanFrame(
      { ...makeQueryItem(9, 4.0), network: 'CAN1' },
      { deltaMs: 0.5, networkTable: sharedTable, netIdx: 1 },
    );
    expect(interned.network).toBe('CAN1');
    expect(interned.deltaMs).toBe(0.5);
  });
});

describe('CAN REST protocol builders, readers, and GuiClient methods', () => {
  it('builds exact query paths matching GUI server parse_can_query_params', () => {
    expect(buildCanSummaryPath('run/1')).toBe('api/runs/run%2F1/can/summary');
    expect(
      buildCanFramesQueryPath('run-1', {
        networks: ['CAN_A', 'CAN_B'],
        can_ids: [0x123, 0x0cf00400],
        extended: true,
        rtr: false,
        fd: true,
        pgns: [0xf004],
        sas: [0x00],
        das: [0x21],
        da_kind: 'specific',
        from_ms: 100,
        to_ms: 500,
        direction: 'backward',
        before_seq: 1000,
        limit: 250,
        scan_limit_chunks: 32,
      }),
    ).toBe(
      'api/runs/run-1/can/frames?network=CAN_A&network=CAN_B&can_id=291&can_id=217056256&extended=true&rtr=false&fd=true&pgn=61444&sa=0&da=33&da_kind=specific&from_ms=100&to_ms=500&direction=backward&before_seq=1000&limit=250&scan_limit_chunks=32',
    );
    expect(
      buildCanBucketsQueryPath('run-1', {
        networks: ['J1939_CAN'],
        bucket_count: 120,
        scan_limit_chunks: 64,
        after_seq: 50,
      }),
    ).toBe(
      'api/runs/run-1/can/buckets?network=J1939_CAN&bucket_count=120&scan_limit_chunks=64&after_seq=50',
    );
  });

  it('strictly parses summary, frames, and buckets responses and forwards AbortSignal on GuiClient', async () => {
    const requests: HttpRequest[] = [];
    const summaryPayload: CanRunSummaryResponse = {
      format: 1,
      retention: makeRetention({ dropped_frames: 12, oldest_seq: 13 }),
      networks: [
        {
          name: 'J1939_CAN',
          total_frames: 1_000,
          dropped_frames: 12,
          untimed_dropped: 0,
          dropped_from_ns: 0,
          dropped_before_ns: 12_000_000,
          dropped_from_ms: 0,
          dropped_before_ms: 12,
        },
      ],
    };
    const framesPayload: CanFramesQueryResponse = {
      retention: makeRetention(),
      networks: ['J1939_CAN'],
      items: [makeQueryItem(10), makeQueryItem(11)],
      has_more: true,
      scan_limited: false,
      cursor_seq: 11,
      scanned_chunks: 1,
      skipped_chunks: 4,
      total_chunks_in_range: 5,
      requested_evicted: false,
    };
    const bucketsPayload: CanBucketsResponse = {
      retention: makeRetention(),
      from_ns: 0,
      to_ns: 1_000_000_000,
      from_ms: 0,
      to_ms: 1_000,
      buckets: [
        {
          from_ns: 0,
          to_ns: 499_999_999,
          from_ms: 0,
          to_ms: 499.999999,
          count: 400,
          first_seq: 1,
          last_seq: 400,
        },
        {
          from_ns: 500_000_000,
          to_ns: 1_000_000_000,
          from_ms: 500,
          to_ms: 1_000,
          count: 600,
          first_seq: 401,
          last_seq: 1_000,
        },
      ],
      approximate: false,
      complete: true,
      cursor_seq: null,
    };

    const http: HttpTransport = (req, done) => {
      requests.push(req);
      if (req.path.includes('/can/summary')) done({ ok: true, body: summaryPayload });
      else if (req.path.includes('/can/frames')) done({ ok: true, body: framesPayload });
      else if (req.path.includes('/can/buckets')) done({ ok: true, body: bucketsPayload });
      else done({ ok: false, error: new HttpError(404, 'Not Found', null) });
    };

    const client = createClient({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'tok',
      http,
    });
    const ac = new AbortController();

    expect(await client.getCanSummary('run-1', { signal: ac.signal })).toEqual(summaryPayload);
    expect(
      await client.queryCanFrames(
        'run-1',
        { direction: 'backward', limit: 2 },
        { signal: ac.signal },
      ),
    ).toEqual(framesPayload);
    expect(await client.getCanBuckets('run-1', { bucket_count: 2 }, { signal: ac.signal })).toEqual(
      bucketsPayload,
    );

    expect(requests.map((r) => r.path)).toEqual([
      'api/runs/run-1/can/summary',
      'api/runs/run-1/can/frames?direction=backward&limit=2',
      'api/runs/run-1/can/buckets?bucket_count=2',
    ]);
    expect(requests.every((r) => r.signal === ac.signal)).toBe(true);

    // Negative strict reader checks
    expect(() => readCanRunSummary({ format: 1 })).toThrow();
    expect(() => readCanFramesQuery({ items: 'bad' })).toThrow();
    expect(() => readCanBuckets({ buckets: [] })).toThrow();
    client.close();
  });
});

describe('createCanQueryController (headless, platform-agnostic)', () => {
  it('pages older and newer frames while trimming the far end to keep the sliding window bounded', async () => {
    const queryCalls: Record<string, unknown>[] = [];
    const mockClient: CanQueryClient = {
      getCanSummary: async () => ({
        format: 1,
        retention: makeRetention({ oldest_seq: 1, latest_seq: 20 }),
        networks: [],
      }),
      queryCanFrames: async (_runId, params = {}) => {
        queryCalls.push({ ...params });
        if (params.direction === 'backward' && params.before_seq === 15) {
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 20 }),
            networks: ['J1939_CAN'],
            items: [10, 11, 12, 13, 14].map((s) => makeQueryItem(s)),
            has_more: true,
            scan_limited: false,
            cursor_seq: 10,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 2,
            requested_evicted: false,
          };
        }
        if (params.direction === 'forward' && params.after_seq === 17) {
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 20 }),
            networks: ['J1939_CAN'],
            items: [18, 19, 20].map((s) => makeQueryItem(s)),
            has_more: false,
            scan_limited: false,
            cursor_seq: 20,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          };
        }
        return {
          retention: makeRetention({ oldest_seq: 1, latest_seq: 20 }),
          networks: ['J1939_CAN'],
          items: [],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 0,
          skipped_chunks: 0,
          total_chunks_in_range: 0,
          requested_evicted: false,
        };
      },
      getCanBuckets: async () => ({
        retention: makeRetention(),
        from_ns: 0,
        to_ns: 20_000_000,
        from_ms: 0,
        to_ms: 20,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
    };

    const ctrl = createCanQueryController(mockClient, { maxWindowRows: 8, pageSize: 5 });
    ctrl.setRun('run-1');

    // Seed from live window [15..20] (6 rows), load 5 older [10..14] -> 11 total -> trim newest to [10..17] (8 rows)
    const addedOlder = await ctrl.loadOlder([15, 16, 17, 18, 19, 20].map((s) => makeSeedFrame(s)));
    expect(addedOlder).toBe(5);
    expect(ctrl.state().mode).toBe('scrollback');
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([10, 11, 12, 13, 14, 15, 16, 17]);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().hasNewer).toBe(true);
    // Seam deltaMs is recomputed accurately across the merged page boundary
    expect(ctrl.state().frames[0].deltaMs).toBeNull();
    expect(ctrl.state().frames[5].deltaMs).toBe(1);

    // Load newer [18..20] -> 11 total -> trim oldest to [13..20] (8 rows) and keep hasOlder=true
    const addedNewer = await ctrl.loadNewer();
    expect(addedNewer).toBe(3);
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().hasNewer).toBe(false);

    // Returning to live clears scrollback frames cleanly
    ctrl.returnToLive();
    expect(ctrl.state().mode).toBe('live');
    expect(ctrl.state().frames).toEqual([]);
    ctrl.dispose();
  });

  it('continues across scan_limited: true hops with live progress and supports AbortController cancellation', async () => {
    const observedProgress: CanQueryProgress[] = [];
    let hop = 0;
    let resolveHop2!: (resp: CanFramesQueryResponse) => void;
    let hop2Aborted = false;

    const mockClient: CanQueryClient = {
      getCanSummary: async () => ({ format: 1, retention: makeRetention(), networks: [] }),
      getCanBuckets: async () => ({
        retention: makeRetention(),
        from_ns: 0,
        to_ns: 0,
        from_ms: 0,
        to_ms: 0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      }),
      queryCanFrames: (_runId, params = {}, options) => {
        hop += 1;
        if (hop === 1) {
          return Promise.resolve({
            retention: makeRetention({ dropped_frames: 50, oldest_seq: 51 }),
            networks: ['J1939_CAN'],
            items: [makeQueryItem(900)],
            has_more: true,
            scan_limited: true,
            cursor_seq: 500,
            scanned_chunks: 64,
            skipped_chunks: 100,
            total_chunks_in_range: 400,
            requested_evicted: false,
          });
        }
        return new Promise((resolve, reject) => {
          resolveHop2 = resolve;
          options?.signal?.addEventListener('abort', () => {
            hop2Aborted = true;
            reject(new HttpError(0, 'aborted', null));
          });
          // Verify cursor_seq from hop 1 was forwarded as before_seq
          expect(params.before_seq).toBe(500);
        });
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 10, scanLimitChunks: 64 });
    ctrl.setRun('run-sparse');
    ctrl.subscribe((s) => {
      if (s.progress) observedProgress.push(s.progress);
    });

    const pending = ctrl.queryLatest({ pgns: [0xfeec] });
    // Wait a microtask for hop 1 to publish progress and launch hop 2
    await Promise.resolve();
    await Promise.resolve();

    expect(observedProgress).toHaveLength(1);
    expect(observedProgress[0]).toEqual({
      active: true,
      direction: 'backward',
      scannedChunks: 64,
      skippedChunks: 100,
      totalChunksInRange: 400,
      cursorSeq: 500,
    });
    expect(ctrl.state().loading).toBe(true);

    // Cancel mid-scan -> aborts hop 2 cleanly with no error
    ctrl.cancel();
    await pending;
    expect(hop2Aborted).toBe(true);
    expect(ctrl.state().loading).toBe(false);
    expect(ctrl.state().progress).toBeNull();
    expect(ctrl.state().error).toBeNull();
    void resolveHop2;
  });

  it('jumps to timestamp (falling back backward when empty) and merges multi-hop buckets', async () => {
    const calls: string[] = [];
    let bucketHop = 0;
    const mockClient: CanQueryClient = {
      getCanSummary: async () => ({
        format: 1,
        retention: makeRetention({ dropped_frames: 20, oldest_seq: 21, oldest_ms: 21 }),
        networks: [],
      }),
      queryCanFrames: async (_runId, params = {}) => {
        calls.push(`${params.direction}:${params.from_ms ?? ''}:${params.to_ms ?? ''}`);
        if (params.direction === 'forward') {
          return {
            retention: makeRetention({ oldest_seq: 21, latest_seq: 500, dropped_frames: 20 }),
            networks: ['J1939_CAN'],
            items: [],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: true,
          };
        }
        return {
          retention: makeRetention({ oldest_seq: 21, latest_seq: 500, dropped_frames: 20 }),
          networks: ['J1939_CAN'],
          items: [makeQueryItem(498, 498), makeQueryItem(499, 499)],
          has_more: true,
          scan_limited: false,
          cursor_seq: 498,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        };
      },
      getCanBuckets: async (_runId, params = {}) => {
        bucketHop += 1;
        if (bucketHop === 1) {
          return {
            retention: makeRetention(),
            from_ns: 0,
            to_ns: 1_000_000_000,
            from_ms: 0,
            to_ms: 1_000,
            buckets: [
              {
                from_ns: 0,
                to_ns: 500_000_000,
                from_ms: 0,
                to_ms: 500,
                count: 10,
                first_seq: 1,
                last_seq: 10,
              },
              {
                from_ns: 500_000_001,
                to_ns: 1_000_000_000,
                from_ms: 500,
                to_ms: 1_000,
                count: 0,
                first_seq: 0,
                last_seq: 0,
              },
            ],
            approximate: false,
            complete: false,
            cursor_seq: 10,
          };
        }
        expect(params.after_seq).toBe(10);
        return {
          retention: makeRetention(),
          from_ns: 0,
          to_ns: 1_000_000_000,
          from_ms: 0,
          to_ms: 1_000,
          buckets: [
            {
              from_ns: 0,
              to_ns: 500_000_000,
              from_ms: 0,
              to_ms: 500,
              count: 2,
              first_seq: 11,
              last_seq: 12,
            },
            {
              from_ns: 500_000_001,
              to_ns: 1_000_000_000,
              from_ms: 500,
              to_ms: 1_000,
              count: 5,
              first_seq: 13,
              last_seq: 17,
            },
          ],
          approximate: true,
          complete: true,
          cursor_seq: null,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-jump');

    await ctrl.loadBuckets({}, { bucketCount: 2 });
    expect(ctrl.state().buckets.map((b) => b.count)).toEqual([12, 5]);
    expect(ctrl.state().bucketsApproximate).toBe(true);
    expect(ctrl.state().bucketsRangeMs).toEqual({ fromMs: 0, toMs: 1_000 });

    await ctrl.jumpToTime(999);
    expect(calls).toEqual(['forward:999:', 'backward::999']);
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([498, 499]);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().hasNewer).toBe(true);
    ctrl.dispose();
  });

  it('pins from_ns and to_ns from hop 1 across bucket continuation hops (B1)', async () => {
    const receivedParams: Record<string, unknown>[] = [];
    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        throw new Error('unused');
      },
      async getCanBuckets(_runId, params = {}) {
        receivedParams.push({ ...params });
        if (receivedParams.length === 1) {
          return {
            retention: makeRetention({ latest_at_ns: 10_000_000_000, latest_ms: 10_000 }),
            from_ns: 0,
            to_ns: 10_000_000_000,
            from_ms: 0,
            to_ms: 10_000,
            buckets: [
              {
                from_ns: 0,
                to_ns: 5_000_000_000,
                from_ms: 0,
                to_ms: 5_000,
                count: 50,
                first_seq: 1,
                last_seq: 50,
              },
              {
                from_ns: 5_000_000_000,
                to_ns: 10_000_000_000,
                from_ms: 5_000,
                to_ms: 10_000,
                count: 0,
                first_seq: 0,
                last_seq: 0,
              },
            ],
            approximate: false,
            complete: false,
            cursor_seq: 500,
          };
        }
        // Even if the live run advanced to 20s, hop 2 received pinned from_ns/to_ns from hop 1.
        expect(params.from_ns).toBe(0);
        expect(params.to_ns).toBe(10_000_000_000);
        expect(params.after_seq).toBe(500);
        return {
          retention: makeRetention({ latest_at_ns: 20_000_000_000, latest_ms: 20_000 }),
          from_ns: 0,
          to_ns: 10_000_000_000,
          from_ms: 0,
          to_ms: 10_000,
          buckets: [
            {
              from_ns: 0,
              to_ns: 5_000_000_000,
              from_ms: 0,
              to_ms: 5_000,
              count: 5,
              first_seq: 501,
              last_seq: 505,
            },
            {
              from_ns: 5_000_000_000,
              to_ns: 10_000_000_000,
              from_ms: 5_000,
              to_ms: 10_000,
              count: 45,
              first_seq: 506,
              last_seq: 550,
            },
          ],
          approximate: false,
          complete: true,
          cursor_seq: null,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-live-buckets');
    const merged = await ctrl.loadBuckets({}, { bucketCount: 2, scanLimitChunks: 2 });
    expect(receivedParams).toHaveLength(2);
    expect(merged?.to_ms).toBe(10_000);
    expect(ctrl.state().bucketsRangeMs).toEqual({ fromMs: 0, toMs: 10_000 });
    expect(ctrl.state().buckets.at(-1)?.to_ms).toBe(10_000);
    expect(ctrl.state().buckets.map((b) => b.count)).toEqual([55, 45]);
    ctrl.dispose();
  });

  it('clears old-filter frames on filter switch and preserves partial results on cancel() without mixing filters (B2)', async () => {
    let hop2Started!: () => void;
    const hop2Promise = new Promise<void>((r) => {
      hop2Started = r;
    });
    let call = 0;

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}, options) {
        call += 1;
        // Call 1: initial CAN_A queryLatest
        if (call === 1) {
          return {
            retention: makeRetention(),
            networks: ['CAN_A'],
            items: [
              { ...makeQueryItem(10, 10), network: 'CAN_A' },
              { ...makeQueryItem(20, 20), network: 'CAN_A' },
            ],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          };
        }
        // Call 2: hop 1 of CAN_B queryLatest (scan_limited: true with 2 partial items)
        if (call === 2) {
          expect(params.networks).toEqual(['CAN_B']);
          return {
            retention: makeRetention(),
            networks: ['CAN_B'],
            items: [
              { ...makeQueryItem(50, 50), network: 'CAN_B' },
              { ...makeQueryItem(60, 60), network: 'CAN_B' },
            ],
            has_more: true,
            scan_limited: true,
            cursor_seq: 49,
            scanned_chunks: 2,
            skipped_chunks: 0,
            total_chunks_in_range: 5,
            requested_evicted: false,
          };
        }
        // Call 3: hop 2 of CAN_B queryLatest (hangs until cancel)
        if (call === 3) {
          hop2Started();
          return new Promise<CanFramesQueryResponse>((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => reject(new HttpError(0, 'aborted', null)),
              { once: true },
            );
          });
        }
        // Call 4: subsequent loadNewer() after cancel must use CAN_B filter and merge only CAN_B frames
        expect(params.networks).toEqual(['CAN_B']);
        expect(params.after_seq).toBe(60);
        return {
          retention: makeRetention(),
          networks: ['CAN_B'],
          items: [{ ...makeQueryItem(70, 70), network: 'CAN_B' }],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 10 });
    ctrl.setRun('run-b2');

    await ctrl.queryLatest({ networks: ['CAN_A'] });
    expect(ctrl.state().frames.map((f) => [f.network, f.seq])).toEqual([
      ['CAN_A', 10],
      ['CAN_A', 20],
    ]);

    const switchPromise = ctrl.queryLatest({ networks: ['CAN_B'] });
    // Old CAN_A frames are cleared immediately when starting the new filter
    expect(ctrl.state().frames).toEqual([]);
    await hop2Promise;
    // Hop 1 partial CAN_B items are already committed while hop 2 is in flight
    expect(ctrl.state().frames.map((f) => [f.network, f.seq])).toEqual([
      ['CAN_B', 50],
      ['CAN_B', 60],
    ]);

    ctrl.cancel();
    await switchPromise;
    expect(ctrl.state().loading).toBe(false);
    expect(ctrl.state().progress).toBeNull();
    expect(ctrl.state().filter).toEqual({ networks: ['CAN_B'] });
    expect(ctrl.state().frames.map((f) => [f.network, f.seq])).toEqual([
      ['CAN_B', 50],
      ['CAN_B', 60],
    ]);

    await ctrl.loadNewer();
    expect(ctrl.state().frames.map((f) => [f.network, f.seq])).toEqual([
      ['CAN_B', 50],
      ['CAN_B', 60],
      ['CAN_B', 70],
    ]);
    ctrl.dispose();
  });

  it('guards against oscillating cursors, backward cursor_seq=0, and excessive hops (B6)', async () => {
    const sentBeforeSeqs: (number | undefined)[] = [];
    let frameCalls = 0;
    let bucketCalls = 0;
    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}) {
        frameCalls += 1;
        sentBeforeSeqs.push(params.before_seq);
        if (params.direction === 'backward') {
          // Return cursor_seq=0 on backward scan_limited: must stop without sending before_seq=0
          return {
            retention: makeRetention(),
            networks: ['J1939_CAN'],
            items: [makeQueryItem(1, 1)],
            has_more: false,
            scan_limited: true,
            cursor_seq: 0,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          };
        }
        // Forward oscillating cursor: 100 -> 200 -> 100 -> must stop on call 3
        const oscillating = [100, 200, 100, 200];
        return {
          retention: makeRetention(),
          networks: ['J1939_CAN'],
          items: [],
          has_more: true,
          scan_limited: true,
          cursor_seq: oscillating[(frameCalls - 1) % oscillating.length],
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 10,
          requested_evicted: false,
        };
      },
      async getCanBuckets() {
        bucketCalls += 1;
        // Oscillating cursor: 100 -> 200 -> 100 -> must stop on call 3
        const oscillating = [100, 200, 100, 200];
        return {
          retention: makeRetention(),
          from_ns: 0,
          to_ns: 1_000_000_000,
          from_ms: 0,
          to_ms: 1_000,
          buckets: [
            {
              from_ns: 0,
              to_ns: 1_000_000_000,
              from_ms: 0,
              to_ms: 1_000,
              count: 1,
              first_seq: 1,
              last_seq: 1,
            },
          ],
          approximate: false,
          complete: false,
          cursor_seq: oscillating[(bucketCalls - 1) % oscillating.length],
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { maxScanHops: 5 });
    ctrl.setRun('run-b6');

    await ctrl.queryLatest();
    expect(sentBeforeSeqs).toEqual([undefined]);
    expect(ctrl.state().error).toBeNull();
    expect(ctrl.state().hasOlder).toBe(false);

    frameCalls = 0;
    await ctrl.loadNewer();
    expect(frameCalls).toBe(3);

    await ctrl.loadBuckets();
    expect(bucketCalls).toBe(3);

    // Monotonically advancing server still bounded by maxScanHops
    let monotonicCalls = 0;
    const runawayClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        monotonicCalls += 1;
        return {
          retention: makeRetention(),
          networks: ['J1939_CAN'],
          items: [],
          has_more: true,
          scan_limited: true,
          cursor_seq: monotonicCalls * 10,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1000,
          requested_evicted: false,
        };
      },
    };
    const bounded = createCanQueryController(runawayClient, { maxScanHops: 4 });
    bounded.setRun('run-cap');
    await bounded.loadNewer();
    expect(monotonicCalls).toBe(4);
    ctrl.dispose();
    bounded.dispose();
  });

  it('clears conflicting time bounds and preserves targetMs frame on forward jumpToTime and filter on loadOlder', async () => {
    const receivedParams: Record<string, unknown>[] = [];
    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}) {
        receivedParams.push({ ...params });
        if (params.direction === 'forward') {
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 100 }),
            networks: ['CAN_A'],
            items: [
              makeQueryItem(20, 500),
              makeQueryItem(21, 501),
              makeQueryItem(22, 502),
              makeQueryItem(23, 503),
              makeQueryItem(24, 504),
            ],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          };
        }
        return {
          retention: makeRetention({ oldest_seq: 1, latest_seq: 100 }),
          networks: ['CAN_A'],
          items: [makeQueryItem(5, 50)],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { maxWindowRows: 3, pageSize: 5 });
    ctrl.setRun('run-jump-trim');

    await ctrl.jumpToTime(500, {
      filter: { networks: ['CAN_A'], from_ns: 100_000_000, to_ms: 200 },
    });
    expect(receivedParams[0]).toMatchObject({
      networks: ['CAN_A'],
      from_ms: 500,
      direction: 'forward',
    });
    expect(receivedParams[0]['from_ns']).toBeUndefined();
    expect(receivedParams[0]['to_ms']).toBeUndefined();
    // Forward jump keeps the targetMs frame (seq 20) and trims the far/newer end (23, 24)
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([20, 21, 22]);
    expect(ctrl.state().hasNewer).toBe(true);

    // Transitioning live -> scrollback via loadOlder preserves the passed filter
    ctrl.returnToLive();
    const seed = createLazyCanFrame(
      {
        seq: 10,
        atMs: 100,
        deltaMs: null,
        netIdx: 0,
        id: 0x100,
        flags: 0,
        dlc: 1,
        dataHex: '01',
      },
      ['CAN_A'],
    );
    await ctrl.loadOlder([seed], { filter: { networks: ['CAN_A'] } });
    expect(receivedParams[1]).toMatchObject({
      networks: ['CAN_A'],
      before_seq: 10,
      direction: 'backward',
    });
    expect(ctrl.state().filter).toEqual({ networks: ['CAN_A'] });
    ctrl.dispose();
  });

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

  it('fetches pre-focus context frames on jumpToTime when contextBefore > 0', async () => {
    const receivedParams: Record<string, unknown>[] = [];
    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}) {
        receivedParams.push({ ...params });
        if (params.direction === 'forward') {
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
            networks: ['J1939_CAN'],
            items: [makeQueryItem(50, 50), makeQueryItem(51, 60), makeQueryItem(52, 70)],
            has_more: true,
            scan_limited: false,
            cursor_seq: 52,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 4,
            requested_evicted: false,
          };
        }
        return {
          retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
          networks: ['J1939_CAN'],
          items: [makeQueryItem(47, 20), makeQueryItem(48, 30), makeQueryItem(49, 40)],
          has_more: true,
          scan_limited: false,
          cursor_seq: 47,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 4,
          requested_evicted: true,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 10 });
    ctrl.setRun('run-context');

    await ctrl.jumpToTime(50, {
      filter: { networks: ['J1939_CAN'], from_ns: 10_000_000, to_ms: 40 },
      contextBefore: 4,
    });

    expect(receivedParams).toHaveLength(2);
    expect(receivedParams[0]).toMatchObject({
      networks: ['J1939_CAN'],
      direction: 'forward',
      from_ms: 50,
      limit: 6,
    });
    expect(receivedParams[0]['from_ns']).toBeUndefined();
    expect(receivedParams[0]['to_ms']).toBeUndefined();

    expect(receivedParams[1]).toMatchObject({
      networks: ['J1939_CAN'],
      direction: 'backward',
      before_seq: 50,
      limit: 4,
    });
    expect(receivedParams[1]['from_ns']).toBeUndefined();
    expect(receivedParams[1]['from_ms']).toBeUndefined();
    expect(receivedParams[1]['to_ns']).toBeUndefined();
    expect(receivedParams[1]['to_ms']).toBeUndefined();

    const st = ctrl.state();
    expect(st.loading).toBe(false);
    expect(st.frames.map((f) => f.seq)).toEqual([47, 48, 49, 50, 51, 52]);
    expect(st.frames.map((f) => f.atMs)).toEqual([20, 30, 40, 50, 60, 70]);
    expect(st.frames.map((f) => f.deltaMs)).toEqual([null, 10, 10, 10, 10, 10]);
    expect(st.hasOlder).toBe(true);
    expect(st.hasNewer).toBe(true);
    expect(st.requestedEvicted).toBe(true);
    ctrl.dispose();
  });

  it('skips backward pre-context fetch when firstForwardSeq <= oldestAvailable, falls back when forward empty, and preserves behavior when omitted', async () => {
    const calls: {
      direction?: string;
      before_seq?: number;
      from_ms?: number;
      to_ms?: number;
      limit?: number;
    }[] = [];
    let mode: 'at-oldest' | 'empty-forward' | 'omitted' | 'window-cap' = 'at-oldest';

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}) {
        calls.push({
          direction: params.direction,
          before_seq: params.before_seq,
          from_ms: params.from_ms,
          to_ms: params.to_ms,
          limit: params.limit,
        });
        if (mode === 'at-oldest') {
          return {
            retention: makeRetention({ oldest_seq: 10, latest_seq: 30 }),
            networks: ['CAN0'],
            items: [makeQueryItem(10, 50), makeQueryItem(11, 60)],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          };
        }
        if (mode === 'empty-forward') {
          if (params.direction === 'forward') {
            return {
              retention: makeRetention({ oldest_seq: 1, latest_seq: 20 }),
              networks: ['CAN0'],
              items: [],
              has_more: false,
              scan_limited: false,
              cursor_seq: null,
              scanned_chunks: 1,
              skipped_chunks: 0,
              total_chunks_in_range: 1,
              requested_evicted: false,
            };
          }
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 20 }),
            networks: ['CAN0'],
            items: [makeQueryItem(19, 190), makeQueryItem(20, 200)],
            has_more: true,
            scan_limited: false,
            cursor_seq: 19,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 2,
            requested_evicted: false,
          };
        }
        if (mode === 'omitted') {
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 100 }),
            networks: ['CAN0'],
            items: [makeQueryItem(50, 50), makeQueryItem(51, 60)],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          };
        }
        // window-cap: maxWindowRows=3, pageSize=5, contextBefore=4 -> beforeBudget clamped to 2, forwardPageSize=3
        if (params.direction === 'forward') {
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 100 }),
            networks: ['CAN0'],
            items: [makeQueryItem(20, 50), makeQueryItem(21, 60), makeQueryItem(22, 70)],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          };
        }
        return {
          retention: makeRetention({ oldest_seq: 1, latest_seq: 100 }),
          networks: ['CAN0'],
          items: [makeQueryItem(18, 30), makeQueryItem(19, 40)],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 10 });
    ctrl.setRun('run-context-edge');

    // 1. firstForwardSeq === oldestAvailable (10) -> skip backward fetch, hasOlder = false
    mode = 'at-oldest';
    await ctrl.jumpToTime(50, { contextBefore: 5 });
    expect(calls).toEqual([{ direction: 'forward', from_ms: 50, limit: 5 }]);
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([10, 11]);
    expect(ctrl.state().hasOlder).toBe(false);
    expect(ctrl.state().hasNewer).toBe(false);

    // 2. Empty forward scan -> backward fallback uses full pageSize (10)
    calls.length = 0;
    mode = 'empty-forward';
    await ctrl.jumpToTime(999, { contextBefore: 5 });
    expect(calls).toEqual([
      { direction: 'forward', from_ms: 999, limit: 5 },
      { direction: 'backward', to_ms: 999, limit: 10 },
    ]);
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([19, 20]);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().hasNewer).toBe(false);

    // 3. Omitted or <= 0 contextBefore -> single forward fetch only (unchanged)
    calls.length = 0;
    mode = 'omitted';
    await ctrl.jumpToTime(50);
    await ctrl.jumpToTime(50, { contextBefore: 0 });
    expect(calls).toEqual([
      { direction: 'forward', from_ms: 50, limit: 10 },
      { direction: 'forward', from_ms: 50, limit: 10 },
    ]);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().hasNewer).toBe(false);
    ctrl.dispose();

    // 4. maxWindowRows < pageSize -> beforeBudget clamped to maxWindowRows - 1 so focus frame stays in window
    calls.length = 0;
    mode = 'window-cap';
    const small = createCanQueryController(mockClient, { maxWindowRows: 3, pageSize: 5 });
    small.setRun('run-context-cap');
    await small.jumpToTime(50, { contextBefore: 4 });
    expect(calls).toEqual([
      { direction: 'forward', from_ms: 50, limit: 3 },
      { direction: 'backward', before_seq: 20, limit: 2 },
    ]);
    expect(small.state().frames.map((f) => f.seq)).toEqual([18, 19, 20]);
    expect(small.state().hasOlder).toBe(false);
    expect(small.state().hasNewer).toBe(true);
    small.dispose();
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

  it('scans across multiple pages with a client predicate, stops at maxPredicatePages, and resumes loadOlder from continuation cursor even when frames are empty', async () => {
    // 10 frames across 5 pages (pageSize=2): matches exist ONLY at seq 1 (STD 0x123) and seq 2 (EXT 0x01234567) on page 5.
    const allItems: CanQueryFrameItem[] = [];
    for (let seq = 1; seq <= 10; seq++) {
      const isStdMatch = seq === 1;
      const isExtMatch = seq === 2;
      const id = isStdMatch ? 0x123 : isExtMatch ? 0x01234567 : 0x200 + seq;
      const extended = isExtMatch;
      allItems.push({
        seq,
        at_ns: seq * 1_000_000,
        at_ms: seq,
        network: 'CAN0',
        id,
        id_hex: `0x${id
          .toString(16)
          .toUpperCase()
          .padStart(extended ? 8 : 3, '0')}`,
        extended,
        dlc: 2,
        data: '1122',
        rtr: false,
        fd: false,
        j1939: null,
      });
    }
    const retention = makeRetention({
      total_frames: 10,
      retained_frames: 10,
      oldest_seq: 1,
      latest_seq: 10,
    });
    const seenBeforeSeqs: (number | undefined)[] = [];

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}) {
        seenBeforeSeqs.push(params.before_seq);
        const limit = params.limit ?? 2;
        const eligible = allItems.filter((it) =>
          params.before_seq !== undefined ? it.seq < params.before_seq : true,
        );
        const slice = eligible.slice(Math.max(0, eligible.length - limit));
        const hasMore = eligible.length > slice.length;
        return {
          retention,
          networks: ['CAN0'],
          items: slice,
          has_more: hasMore,
          scan_limited: false,
          cursor_seq: hasMore && slice.length > 0 ? slice[0].seq : null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 5,
          requested_evicted: false,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 2, maxPredicatePages: 2 });
    ctrl.setRun('run-pred-pages');

    const matches123 = (frame: CanFrame) =>
      frame.id === 0x123 || frame.id.toString(16).toUpperCase().startsWith('123');

    // Initial queryLatest scans ONLY 2 pages (seq 9..10, seq 7..8), does NOT load all 5 pages.
    await ctrl.queryLatest({}, { predicate: matches123 });
    expect(seenBeforeSeqs).toEqual([undefined, 9]);
    expect(ctrl.state().frames).toEqual([]);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().loading).toBe(false);

    // Next loadOlder resumes at before_seq=7 (NOT undefined!) and scans pages 3..4 (seq 5..6, seq 3..4).
    const added1 = await ctrl.loadOlder();
    expect(added1).toBe(0);
    expect(seenBeforeSeqs).toEqual([undefined, 9, 7, 5]);
    expect(ctrl.state().frames).toEqual([]);
    expect(ctrl.state().hasOlder).toBe(true);

    // Final loadOlder resumes at before_seq=3, scans page 5 (seq 1..2), and returns both STD 0x123 and EXT 0x01234567.
    const added2 = await ctrl.loadOlder();
    expect(added2).toBe(2);
    expect(seenBeforeSeqs).toEqual([undefined, 9, 7, 5, 3]);
    expect(ctrl.state().frames.map((f) => [f.seq, f.idHex, f.extended])).toEqual([
      [1, '0x123', false],
      [2, '0x01234567', true],
    ]);
    expect(ctrl.state().frames.map((f) => f.deltaMs)).toEqual([null, 1]);
    expect(ctrl.state().hasOlder).toBe(false);

    ctrl.dispose();
  });

  it('handles scan_limited hops with predicate without consuming predicate page budget, preserves cursor on cancel(), and ignores stale delayed responses', async () => {
    const retention = makeRetention({
      total_frames: 100,
      retained_frames: 100,
      oldest_seq: 1,
      latest_seq: 100,
    });
    const pendingResolvers: {
      beforeSeq: number | undefined;
      resolve: (resp: CanFramesQueryResponse) => void;
    }[] = [];

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}) {
        // Intentionally ignore AbortSignal to verify generation-guarded stale response rejection.
        return new Promise<CanFramesQueryResponse>((resolve) => {
          pendingResolvers.push({ beforeSeq: params.before_seq, resolve });
        });
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 2, maxPredicatePages: 1 });
    ctrl.setRun('run-pred-stale');

    // Query A: starts with a scan_limited hop returning 0 items at cursor_seq=60, then hop 2 is in flight.
    const qA = ctrl.queryLatest({}, { predicate: (f) => f.id === 0x123 });
    expect(pendingResolvers).toHaveLength(1);
    expect(pendingResolvers[0].beforeSeq).toBeUndefined();

    pendingResolvers[0].resolve({
      retention,
      networks: ['CAN0'],
      items: [],
      has_more: true,
      scan_limited: true,
      cursor_seq: 60,
      scanned_chunks: 1,
      skipped_chunks: 1,
      total_chunks_in_range: 4,
      requested_evicted: false,
    });
    await new Promise((r) => setTimeout(r, 0));

    // Hop 2 should advance to before_seq=60 without consuming the predicate page budget (maxPredicatePages=1).
    expect(pendingResolvers).toHaveLength(2);
    expect(pendingResolvers[1].beforeSeq).toBe(60);
    expect(ctrl.state().progress?.active).toBe(true);

    // Cancel during hop 2 -> preserves olderCursorSeq=60 and hasOlder=true.
    ctrl.cancel();
    expect(ctrl.state().loading).toBe(false);
    expect(ctrl.state().hasOlder).toBe(true);

    // Resuming loadOlder starts from before_seq=60!
    const qResume = ctrl.loadOlder();
    expect(pendingResolvers).toHaveLength(3);
    expect(pendingResolvers[2].beforeSeq).toBe(60);

    // Before qResume resolves, user changes search criteria -> Query B starts.
    const qB = ctrl.queryLatest({}, { predicate: (f) => f.id === 0x456 });
    expect(pendingResolvers).toHaveLength(4);
    expect(pendingResolvers[3].beforeSeq).toBeUndefined();

    // Resolve Query B first with matching 0x456.
    pendingResolvers[3].resolve({
      retention,
      networks: ['CAN0'],
      items: [
        {
          seq: 90,
          at_ns: 90_000_000,
          at_ms: 90,
          network: 'CAN0',
          id: 0x456,
          id_hex: '0x456',
          extended: false,
          dlc: 1,
          data: 'AA',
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
    });
    await qB;
    expect(ctrl.state().frames.map((f) => f.id)).toEqual([0x456]);

    // Now stale responses from Query A (hop 2) and qResume arrive late -> MUST be ignored!
    const staleResp: CanFramesQueryResponse = {
      retention,
      networks: ['CAN0'],
      items: [
        {
          seq: 10,
          at_ns: 10_000_000,
          at_ms: 10,
          network: 'CAN0',
          id: 0x123,
          id_hex: '0x123',
          extended: false,
          dlc: 1,
          data: 'BB',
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
    };
    pendingResolvers[1].resolve(staleResp);
    pendingResolvers[2].resolve(staleResp);
    await Promise.all([qA, qResume]);

    expect(ctrl.state().frames.map((f) => f.id)).toEqual([0x456]);
    expect(ctrl.state().hasOlder).toBe(false);
    expect(ctrl.state().loading).toBe(false);

    ctrl.dispose();
  });

  it('tracks newerCursorSeq across bounded predicate loadNewer and jumpToTime', async () => {
    const retention = makeRetention({
      total_frames: 6,
      retained_frames: 6,
      oldest_seq: 1,
      latest_seq: 6,
    });
    const allItems: CanQueryFrameItem[] = [1, 2, 3, 4, 5, 6].map((seq) => ({
      seq,
      at_ns: seq * 10_000_000,
      at_ms: seq * 10,
      network: 'CAN0',
      id: seq === 6 ? 0x123 : 0x200 + seq,
      id_hex: `0x${(seq === 6 ? 0x123 : 0x200 + seq).toString(16).toUpperCase()}`,
      extended: false,
      dlc: 1,
      data: '00',
      rtr: false,
      fd: false,
      j1939: null,
    }));
    const seenAfterSeqs: (number | undefined)[] = [];

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}) {
        const limit = params.limit ?? 2;
        if (params.direction === 'forward') {
          seenAfterSeqs.push(params.after_seq);
          const eligible = allItems.filter((it) => {
            if (params.after_seq !== undefined && it.seq <= params.after_seq) return false;
            if (params.from_ms !== undefined && it.at_ms! < params.from_ms) return false;
            return true;
          });
          const slice = eligible.slice(0, limit);
          const hasMore = eligible.length > slice.length;
          return {
            retention,
            networks: ['CAN0'],
            items: slice,
            has_more: hasMore,
            scan_limited: false,
            cursor_seq: hasMore && slice.length > 0 ? slice[slice.length - 1].seq : null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 3,
            requested_evicted: false,
          };
        }
        return {
          retention,
          networks: ['CAN0'],
          items: [],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 2, maxPredicatePages: 1 });
    ctrl.setRun('run-pred-newer');

    // Jump to 10 ms with predicate matching only seq 6 -> forward page 1 (seq 1..2) has 0 matches, stops with hasNewer=true and newerCursorSeq=2.
    await ctrl.jumpToTime(10, { filter: {}, predicate: (f) => f.id === 0x123 });
    expect(ctrl.state().frames).toEqual([]);
    expect(ctrl.state().hasNewer).toBe(true);

    // loadNewer #1 resumes at after_seq=2 (seq 3..4) -> 0 matches, newerCursorSeq=4, hasNewer=true.
    expect(await ctrl.loadNewer()).toBe(0);
    expect(ctrl.state().hasNewer).toBe(true);

    // loadNewer #2 resumes at after_seq=4 (seq 5..6) -> finds seq 6, hasNewer=false.
    expect(await ctrl.loadNewer()).toBe(1);
    expect(seenAfterSeqs).toEqual([undefined, 2, 4]);
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([6]);
    expect(ctrl.state().hasNewer).toBe(false);

    // Forward scan_limited with cursor_seq=0 and has_more=false must set hasNewer=false (symmetry with backward).
    const zeroCursorCtrl = createCanQueryController(
      {
        async getCanSummary() {
          throw new Error('unused');
        },
        async getCanBuckets() {
          throw new Error('unused');
        },
        async queryCanFrames() {
          return {
            retention,
            networks: ['CAN0'],
            items: [],
            has_more: false,
            scan_limited: true,
            cursor_seq: 0,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          };
        },
      },
      { pageSize: 2 },
    );
    zeroCursorCtrl.setRun('run-zero-cursor');
    await zeroCursorCtrl.loadNewer();
    expect(zeroCursorCtrl.state().hasNewer).toBe(false);

    zeroCursorCtrl.dispose();
    ctrl.dispose();
  });

  it('builds J1939 message/detail query paths, parses responses, and handles composite-cursor paging, detail, cancel, and 400 unsupported', async () => {
    expect(
      buildCanJ1939MessagesPath('run/1', {
        networks: ['CAN1'],
        pgns: [0xfeca],
        pgn_prefix: 'FEC',
        sas: [0x21],
        das: [0xff],
        da_kind: 'global',
        transports: ['bam', 'rts_cts'],
        statuses: ['complete', 'incomplete'],
        from_ms: 10,
        to_ms: 500,
        direction: 'backward',
        before_at_ns: 45_000_000,
        before_seq: 8,
        limit: 100,
        scan_limit_chunks: 16,
      }),
    ).toBe(
      'api/runs/run%2F1/can/j1939/messages?network=CAN1&pgn=65226&pgn_prefix=FEC&sa=33&da=255&da_kind=global&transport=bam&transport=rts_cts&status=complete&status=incomplete&from_ms=10&to_ms=500&direction=backward&before_at_ns=45000000&before_seq=8&limit=100&scan_limit_chunks=16',
    );
    expect(buildCanJ1939MessageDetailPath('run/1', 42)).toBe(
      'api/runs/run%2F1/can/j1939/messages/42',
    );

    const makeJ1939Msg = (
      seq: number,
      atMs: number,
      overrides: Partial<CanJ1939MessageItem> = {},
    ): CanJ1939MessageItem => ({
      seq,
      first_seq: seq,
      last_seq: seq + 3,
      at_ns: Math.round(atMs * 1_000_000),
      at_ms: atMs,
      started_at_ns: Math.round((atMs - 3) * 1_000_000),
      started_at_ms: atMs - 3,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN1',
      transport: 'bam',
      status: 'complete',
      abort_reason: 0,
      priority: 7,
      pgn: 0xfeca,
      pgn_hex: '0xFECA',
      pdu1: false,
      sa: 0x21,
      sa_hex: '0x21',
      da: 0xff,
      da_hex: '0xFF',
      da_kind: 'global',
      length: 20,
      expected_length: 20,
      packets_expected: 3,
      packets_received: 3,
      frame_count: 4,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '101112131415161718191A1B1C1D1E1F20212223',
      ...overrides,
    });

    const sampleMessagesResp: CanJ1939MessagesResponse = {
      retention: makeRetention(),
      networks: ['CAN1'],
      items: [makeJ1939Msg(10, 40)],
      has_more: false,
      scan_limited: false,
      cursor_at_ns: null,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
      skipped_non_j1939_frames: 2,
    };
    const sampleDetailResp: CanJ1939MessageDetailResponse = {
      retention: makeRetention(),
      networks: ['CAN1'],
      found: true,
      evicted: false,
      partial_frames_evicted: false,
      message: makeJ1939Msg(10, 40),
      frames: [
        {
          frame: makeQueryItem(10, 37),
          role: 'bam',
          tp_seq: null,
          retransmit: false,
          conflicting: false,
          bad_packet: false,
          from_responder: false,
          direction: 'initiator',
        },
      ],
    };

    expect(readCanJ1939Messages(sampleMessagesResp)).toEqual(sampleMessagesResp);
    expect(readCanJ1939MessageDetail(sampleDetailResp)).toEqual(sampleDetailResp);
    expect(() => readCanJ1939Messages({ items: [] })).toThrow();
    expect(() => readCanJ1939MessageDetail({ found: true })).toThrow();

    // Verify GuiClient HTTP wiring + AbortSignal forwarding
    const seenReqs: HttpRequest[] = [];
    const http: HttpTransport = (req, done) => {
      seenReqs.push(req);
      if (req.path.includes('/can/j1939/messages/10')) done({ ok: true, body: sampleDetailResp });
      else if (req.path.includes('/can/j1939/messages'))
        done({ ok: true, body: sampleMessagesResp });
      else done({ ok: false, error: new HttpError(404, 'Not Found', null) });
    };
    const guiClient = createClient({ baseUrl: 'http://127.0.0.1:8765/', token: 'tok', http });
    const ac = new AbortController();
    expect(
      await guiClient.queryCanJ1939Messages(
        'run-1',
        { pgn_prefix: 'FEC', direction: 'backward', limit: 50 },
        { signal: ac.signal },
      ),
    ).toEqual(sampleMessagesResp);
    expect(await guiClient.getCanJ1939MessageDetail('run-1', 10, { signal: ac.signal })).toEqual(
      sampleDetailResp,
    );
    expect(seenReqs.map((r) => r.path)).toEqual([
      'api/runs/run-1/can/j1939/messages?pgn_prefix=FEC&direction=backward&limit=50',
      'api/runs/run-1/can/j1939/messages/10',
    ]);
    expect(seenReqs.every((r) => r.signal === ac.signal)).toBe(true);
    guiClient.close();

    // Verify CanQueryController J1939 composite-cursor paging, scan_limited continuation, detail, and 400 unsupported
    const allMsgs = [
      makeJ1939Msg(1, 10),
      makeJ1939Msg(5, 20),
      makeJ1939Msg(10, 30),
      makeJ1939Msg(15, 40),
      makeJ1939Msg(20, 50),
    ];
    const seenParams: Record<string, unknown>[] = [];
    let scanLimitedOnce = true;

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        return { format: 1, retention: makeRetention(), networks: [] };
      },
      async queryCanFrames() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanJ1939Messages(_runId, params = {}) {
        seenParams.push({ ...params });
        if (params.pgn_prefix === 'UNSUP') {
          throw new HttpError(400, 'Bad Request', {
            code: 'unsupported',
            message: 'J1939 message reconstruction requires a .canlog or live control connection',
            reason: 'inline-timeline',
          });
        }
        const limit = params.limit ?? 2;
        if (params.direction === 'backward') {
          const eligible = allMsgs.filter((m) => {
            if (params.to_ms !== undefined && m.at_ms > params.to_ms) return false;
            if (params.before_at_ns !== undefined && params.before_seq !== undefined) {
              return (
                m.at_ns < params.before_at_ns ||
                (m.at_ns === params.before_at_ns && m.seq < params.before_seq)
              );
            }
            return true;
          });
          if (scanLimitedOnce && params.before_at_ns === undefined) {
            scanLimitedOnce = false;
            // Hop 1 returns 1 item + scan_limited cursor at (50ms, seq 20)
            return {
              retention: makeRetention(),
              networks: ['CAN1'],
              items: [allMsgs[4]],
              has_more: true,
              scan_limited: true,
              cursor_at_ns: allMsgs[4].at_ns,
              cursor_seq: allMsgs[4].seq,
              scanned_chunks: 1,
              skipped_chunks: 0,
              total_chunks_in_range: 3,
              requested_evicted: false,
              skipped_non_j1939_frames: 1,
            };
          }
          const slice = eligible.slice(-limit);
          const hasMore = eligible.length > slice.length;
          return {
            retention: makeRetention(),
            networks: ['CAN1'],
            items: slice,
            has_more: hasMore,
            scan_limited: false,
            cursor_at_ns: hasMore && slice.length > 0 ? slice[0].at_ns : null,
            cursor_seq: hasMore && slice.length > 0 ? slice[0].seq : null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 3,
            requested_evicted: false,
            skipped_non_j1939_frames: 0,
          };
        }
        const eligible = allMsgs.filter((m) => {
          if (params.from_ms !== undefined && m.at_ms < params.from_ms) return false;
          if (params.after_at_ns !== undefined && params.after_seq !== undefined) {
            return (
              m.at_ns > params.after_at_ns ||
              (m.at_ns === params.after_at_ns && m.seq > params.after_seq)
            );
          }
          return true;
        });
        const slice = eligible.slice(0, limit);
        const hasMore = eligible.length > slice.length;
        return {
          retention: makeRetention(),
          networks: ['CAN1'],
          items: slice,
          has_more: hasMore,
          scan_limited: false,
          cursor_at_ns: hasMore && slice.length > 0 ? slice[slice.length - 1].at_ns : null,
          cursor_seq: hasMore && slice.length > 0 ? slice[slice.length - 1].seq : null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 3,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        };
      },
      async getCanJ1939MessageDetail(_runId, seq) {
        return { ...sampleDetailResp, message: makeJ1939Msg(seq, 30) };
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 2, maxWindowRows: 4 });
    ctrl.setRun('run-j1939');

    // queryJ1939Latest spans 2 hops via composite cursor (50ms, 20) and merges cleanly
    await ctrl.queryJ1939Latest({ networks: ['CAN1'] });
    expect(ctrl.state().j1939Loaded).toBe(true);
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([15, 20]);
    expect(ctrl.state().j1939HasOlder).toBe(true);
    expect(ctrl.state().j1939HasNewer).toBe(false);
    expect(ctrl.state().j1939SkippedNonJ1939Frames).toBe(1);
    expect(seenParams[1]).toMatchObject({ before_at_ns: 50_000_000, before_seq: 20 });

    // loadJ1939Older pages backward with composite cursor (40ms, 15)
    const olderCount = await ctrl.loadJ1939Older();
    expect(olderCount).toBe(2);
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([5, 10, 15, 20]);
    expect(ctrl.state().j1939HasOlder).toBe(true);

    // jumpJ1939ToTime(30) fetches contextBefore (1) + forward (pageSize - 1 = 1)
    await ctrl.jumpJ1939ToTime(30, { contextBefore: 1 });
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([5, 10]);
    expect(ctrl.state().j1939HasOlder).toBe(true);
    expect(ctrl.state().j1939HasNewer).toBe(true);

    // loadJ1939Newer uses composite cursor (30ms, 10)
    const newerCount = await ctrl.loadJ1939Newer();
    expect(newerCount).toBe(2);
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([5, 10, 15, 20]);
    expect(ctrl.state().j1939HasNewer).toBe(false);

    // loadJ1939Detail fetches detail on demand and resets cleanly on setRun
    const detail = await ctrl.loadJ1939Detail(10);
    expect(detail?.message?.seq).toBe(10);
    expect(ctrl.state().j1939DetailSeq).toBe(10);
    expect(ctrl.state().j1939Detail?.found).toBe(true);

    // 400 unsupported transitions cleanly into degraded state without generic error
    await ctrl.queryJ1939Latest({ pgn_prefix: 'UNSUP' });
    expect(ctrl.state().j1939Unsupported).toBe(true);
    expect(ctrl.state().j1939UnsupportedReason).toBe('inline-timeline');
    expect(ctrl.state().j1939Error).toBeNull();
    expect(ctrl.state().j1939Messages).toEqual([]);

    // Switching run resets J1939 state & detail
    ctrl.setRun('run-j1939-2');
    expect(ctrl.state().j1939Unsupported).toBe(false);
    expect(ctrl.state().j1939Detail).toBeNull();
    expect(ctrl.state().j1939Loaded).toBe(false);

    ctrl.dispose();
  });

  it('jumpToSeq lands on exact targetSeq even when >pageSize frames share one timestamp (BF-3)', async () => {
    // 520 frames all at t=10.0ms (seqs 1..520); jumpToSeq(491, { contextBefore: 25 }) must query after_seq=465
    const allFrames = Array.from({ length: 520 }, (_, i) => makeQueryItem(i + 1, 10.0));
    const seenParams: NonNullable<Parameters<CanQueryClient['queryCanFrames']>[1]>[] = [];
    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}) {
        seenParams.push({ ...params });
        const limit = params.limit ?? 500;
        const eligible =
          params.after_seq !== undefined
            ? allFrames.filter((f) => f.seq > params.after_seq!)
            : allFrames;
        const slice = eligible.slice(0, limit);
        const hasMore = eligible.length > slice.length;
        return {
          retention: makeRetention({
            oldest_seq: 1,
            latest_seq: 520,
            total_frames: 520,
            retained_frames: 520,
          }),
          networks: ['CAN0'],
          items: slice,
          has_more: hasMore,
          scan_limited: false,
          cursor_seq: hasMore && slice.length > 0 ? slice[slice.length - 1].seq : null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 50 });
    ctrl.setRun('run-same-ts');
    await ctrl.jumpToSeq(491, { filter: {}, contextBefore: 25 });

    expect(seenParams).toEqual([
      expect.objectContaining({ direction: 'forward', after_seq: 465, limit: 50 }),
    ]);
    const seqs = ctrl.state().frames.map((f) => f.seq);
    expect(seqs[0]).toBe(466);
    expect(seqs).toContain(491);
    expect(seqs[seqs.length - 1]).toBe(515);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().hasNewer).toBe(true);
    ctrl.dispose();
  });

  it('jumpJ1939ToTime(contextBefore=0) keeps j1939HasOlder=true when first_seq===oldest_seq completed later (BF-5)', async () => {
    const retention = makeRetention({
      oldest_seq: 1,
      latest_seq: 10,
      oldest_at_ns: 0,
      latest_at_ns: 30_000_000,
      oldest_ms: 0,
      latest_ms: 30,
    });
    const earlySingle: CanJ1939MessageItem = {
      seq: 2,
      first_seq: 2,
      last_seq: 2,
      at_ns: 5_000_000,
      at_ms: 5,
      started_at_ns: 5_000_000,
      started_at_ms: 5,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN0',
      pgn: 0xf004,
      pgn_hex: '0x0F004',
      priority: 3,
      sa: 0x00,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none',
      transport: 'single',
      status: 'complete',
      expected_length: 8,
      length: 8,
      data: '1122334455667788',
      frame_count: 1,
      packets_expected: 1,
      packets_received: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
      pdu1: false,
      abort_reason: 0,
    };
    const longBam: CanJ1939MessageItem = {
      ...earlySingle,
      seq: 1,
      first_seq: 1,
      last_seq: 6,
      at_ns: 20_000_000,
      at_ms: 20,
      started_at_ns: 0,
      started_at_ms: 0,
      pgn: 0xfeca,
      pgn_hex: '0x0FECA',
      da: 0xff,
      da_hex: '0xFF',
      da_kind: 'global',
      transport: 'bam',
      expected_length: 20,
      length: 20,
      data: '0102030405060708090A0B0C0D0E0F1011121314',
      frame_count: 4,
      packets_expected: 3,
      packets_received: 3,
    };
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
      async queryCanJ1939Messages(_runId, params = {}) {
        if (params.direction === 'forward') {
          return {
            retention,
            networks: ['CAN0'],
            items: [longBam],
            has_more: false,
            scan_limited: false,
            cursor_at_ns: null,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
            skipped_non_j1939_frames: 0,
          };
        }
        return {
          retention,
          networks: ['CAN0'],
          items: [earlySingle],
          has_more: false,
          scan_limited: false,
          cursor_at_ns: null,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-bf5');
    await ctrl.jumpJ1939ToTime(20, { contextBefore: 0 });
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([1]);
    expect(ctrl.state().j1939HasOlder).toBe(true);

    const added = await ctrl.loadJ1939Older();
    expect(added).toBe(1);
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([2, 1]);
    ctrl.dispose();
  });

  it('loadJ1939Detail({ silent: true }) refreshes open Inspector without flashing loading or wiping on transient error (BF-2)', async () => {
    let callNum = 0;
    const baseMsg: CanJ1939MessageItem = {
      seq: 10,
      first_seq: 10,
      last_seq: 11,
      at_ns: 35_000_000,
      at_ms: 35,
      started_at_ns: 30_000_000,
      started_at_ms: 30,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN0',
      pgn: 0xfece,
      pgn_hex: '0x0FECE',
      priority: 6,
      sa: 0x11,
      sa_hex: '0x11',
      da: 0x22,
      da_hex: '0x22',
      da_kind: 'specific',
      transport: 'rts_cts',
      status: 'in_progress',
      expected_length: 20,
      length: 0,
      data: '',
      frame_count: 2,
      packets_expected: 3,
      packets_received: 0,
      retransmit_count: 0,
      conflicting_packets: 0,
      pdu1: false,
      abort_reason: 0,
    };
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
      async getCanJ1939MessageDetail() {
        callNum += 1;
        if (callNum === 1) {
          return {
            retention: makeRetention(),
            networks: ['CAN0'],
            found: true,
            evicted: false,
            partial_frames_evicted: false,
            message: baseMsg,
            frames: [],
          };
        }
        if (callNum === 2) {
          return {
            retention: makeRetention(),
            networks: ['CAN0'],
            found: true,
            evicted: false,
            partial_frames_evicted: false,
            message: {
              ...baseMsg,
              status: 'complete',
              at_ns: 45_000_000,
              at_ms: 45,
              ack_at_ns: 50_000_000,
              ack_at_ms: 50,
              length: 20,
              data: '0102030405060708090A0B0C0D0E0F1011121314',
              frame_count: 6,
              packets_received: 3,
            },
            frames: [],
          };
        }
        throw new Error('transient 503');
      },
    };

    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-bf2');
    await ctrl.loadJ1939Detail(10);
    expect(ctrl.state().j1939Detail?.message?.status).toBe('in_progress');

    const loadingSnapshots: boolean[] = [];
    const unsub = ctrl.subscribe((s) => loadingSnapshots.push(s.j1939DetailLoading));
    await ctrl.loadJ1939Detail(10, { silent: true });
    expect(loadingSnapshots).toEqual([false]);
    expect(ctrl.state().j1939Detail?.message?.status).toBe('complete');
    expect(ctrl.state().j1939Detail?.message?.ack_at_ms).toBe(50);

    // Silent transient error preserves existing detail without flashing error
    await ctrl.loadJ1939Detail(10, { silent: true });
    expect(ctrl.state().j1939Detail?.message?.status).toBe('complete');
    expect(ctrl.state().j1939DetailError).toBeNull();
    unsub();
    ctrl.dispose();
  });

  it('pages across compound (atNs, seq) cursor boundaries when multiple J1939 messages share identical atNs and guards non-advancing cursors', async () => {
    const makeSameTsMsg = (seq: number, atMs: number): CanJ1939MessageItem => ({
      seq,
      first_seq: seq,
      last_seq: seq,
      at_ns: Math.round(atMs * 1_000_000),
      at_ms: atMs,
      started_at_ns: Math.round(atMs * 1_000_000),
      started_at_ms: atMs,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN1',
      transport: 'single',
      status: 'complete',
      abort_reason: 0,
      priority: 3,
      pgn: 0xf004,
      pgn_hex: '0x0F004',
      pdu1: false,
      sa: 0x00,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none',
      length: 8,
      expected_length: 8,
      packets_expected: 1,
      packets_received: 1,
      frame_count: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '0102030405060708',
    });

    // Four distinct messages share at_ns = 20_000_000 (seqs 2, 5, 8, 11).
    const allMsgs: CanJ1939MessageItem[] = [
      makeSameTsMsg(1, 10),
      makeSameTsMsg(2, 20),
      makeSameTsMsg(5, 20),
      makeSameTsMsg(8, 20),
      makeSameTsMsg(11, 20),
      makeSameTsMsg(20, 30),
    ];
    const seenCursors: {
      direction?: string;
      before_at_ns?: number;
      before_seq?: number;
      after_at_ns?: number;
      after_seq?: number;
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
      async queryCanJ1939Messages(_runId, params = {}) {
        seenCursors.push({
          direction: params.direction,
          before_at_ns: params.before_at_ns,
          before_seq: params.before_seq,
          after_at_ns: params.after_at_ns,
          after_seq: params.after_seq,
        });
        const limit = params.limit ?? 2;
        if (params.direction === 'backward') {
          const eligible = allMsgs.filter((m) =>
            params.before_at_ns !== undefined && params.before_seq !== undefined
              ? m.at_ns < params.before_at_ns ||
                (m.at_ns === params.before_at_ns && m.seq < params.before_seq)
              : true,
          );
          const slice = eligible.slice(-limit);
          const hasMore = eligible.length > slice.length;
          return {
            retention: makeRetention(),
            networks: ['CAN1'],
            items: slice,
            has_more: hasMore,
            scan_limited: false,
            cursor_at_ns: hasMore && slice.length > 0 ? slice[0].at_ns : null,
            cursor_seq: hasMore && slice.length > 0 ? slice[0].seq : null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 2,
            requested_evicted: false,
            skipped_non_j1939_frames: 0,
          };
        }
        const eligible = allMsgs.filter((m) =>
          params.after_at_ns !== undefined && params.after_seq !== undefined
            ? m.at_ns > params.after_at_ns ||
              (m.at_ns === params.after_at_ns && m.seq > params.after_seq)
            : true,
        );
        const slice = eligible.slice(0, limit);
        const hasMore = eligible.length > slice.length;
        return {
          retention: makeRetention(),
          networks: ['CAN1'],
          items: slice,
          has_more: hasMore,
          scan_limited: false,
          cursor_at_ns: hasMore && slice.length > 0 ? slice[slice.length - 1].at_ns : null,
          cursor_seq: hasMore && slice.length > 0 ? slice[slice.length - 1].seq : null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 2, maxWindowRows: 4 });
    ctrl.setRun('run-same-atns');

    await ctrl.queryJ1939Latest();
    expect(ctrl.state().j1939Messages.map((m) => [m.at_ms, m.seq])).toEqual([
      [20, 11],
      [30, 20],
    ]);
    expect(ctrl.state().j1939HasOlder).toBe(true);

    // Older page 1 crosses within at_ns = 20_000_000 using (20_000_000, 11) -> [5, 8]
    expect(await ctrl.loadJ1939Older()).toBe(2);
    expect(seenCursors[1]).toMatchObject({
      direction: 'backward',
      before_at_ns: 20_000_000,
      before_seq: 11,
    });
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([5, 8, 11, 20]);
    expect(ctrl.state().j1939HasOlder).toBe(true);
    expect(ctrl.state().j1939HasNewer).toBe(false);

    // Older page 2 crosses (20_000_000, 5) -> [1, 2], trimming newest [11, 20] -> [1, 2, 5, 8]
    expect(await ctrl.loadJ1939Older()).toBe(2);
    expect(seenCursors[2]).toMatchObject({
      direction: 'backward',
      before_at_ns: 20_000_000,
      before_seq: 5,
    });
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([1, 2, 5, 8]);
    expect(ctrl.state().j1939HasOlder).toBe(false);
    expect(ctrl.state().j1939HasNewer).toBe(true);

    // Newer page resumes strictly after (20_000_000, 8) -> [11, 20], trimming oldest [1, 2] -> [5, 8, 11, 20]
    expect(await ctrl.loadJ1939Newer()).toBe(2);
    expect(seenCursors[3]).toMatchObject({
      direction: 'forward',
      after_at_ns: 20_000_000,
      after_seq: 8,
    });
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([5, 8, 11, 20]);
    expect(ctrl.state().j1939HasOlder).toBe(true);
    expect(ctrl.state().j1939HasNewer).toBe(false);
    ctrl.dispose();

    // Non-advancing same-atNs compound cursor (seq stalls or regresses) must stop without looping.
    let stalledCalls = 0;
    const stalledClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanJ1939Messages() {
        stalledCalls += 1;
        // Hop 1 returns (20ms, 8); hop 2 returns (20ms, 8) (stalled) -> loop must break on hop 2
        return {
          retention: makeRetention(),
          networks: ['CAN1'],
          items: stalledCalls === 1 ? [makeSameTsMsg(8, 20)] : [],
          has_more: true,
          scan_limited: true,
          cursor_at_ns: 20_000_000,
          cursor_seq: stalledCalls === 1 ? 8 : 9,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 4,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        };
      },
    };
    const guarded = createCanQueryController(stalledClient, { pageSize: 5, maxScanHops: 10 });
    guarded.setRun('run-stalled-cursor');
    await guarded.queryJ1939Latest();
    expect(stalledCalls).toBe(2);
    expect(guarded.state().j1939Messages.map((m) => m.seq)).toEqual([8]);
    expect(guarded.state().j1939Loading).toBe(false);
    guarded.dispose();
  });

  it('discards stale in-flight raw and J1939 scan responses and errors on setRun(), returnToLive(), and cancelJ1939()', async () => {
    const rawPending: {
      runId: string;
      direction?: string;
      resolve: (resp: CanFramesQueryResponse) => void;
      reject: (err: unknown) => void;
    }[] = [];
    const j1939Pending: {
      runId: string;
      resolve: (resp: CanJ1939MessagesResponse) => void;
      reject: (err: unknown) => void;
    }[] = [];

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      queryCanFrames(runId, params = {}) {
        // Deliberately ignore AbortSignal to verify generation + runId stale-response guards.
        return new Promise<CanFramesQueryResponse>((resolve, reject) => {
          rawPending.push({ runId, direction: params.direction, resolve, reject });
        });
      },
      queryCanJ1939Messages(runId) {
        return new Promise<CanJ1939MessagesResponse>((resolve, reject) => {
          j1939Pending.push({ runId, resolve, reject });
        });
      },
    };

    const makeJ1939Resp = (
      seqs: number[],
      overrides: Partial<CanJ1939MessagesResponse> = {},
    ): CanJ1939MessagesResponse => ({
      retention: makeRetention(),
      networks: ['CAN1'],
      items: seqs.map((seq) => ({
        seq,
        first_seq: seq,
        last_seq: seq,
        at_ns: seq * 1_000_000,
        at_ms: seq,
        started_at_ns: seq * 1_000_000,
        started_at_ms: seq,
        ack_at_ns: null,
        ack_at_ms: null,
        network: 'CAN1',
        transport: 'single',
        status: 'complete',
        abort_reason: 0,
        priority: 3,
        pgn: 0xf004,
        pgn_hex: '0x0F004',
        pdu1: false,
        sa: 0,
        sa_hex: '0x00',
        da: null,
        da_hex: null,
        da_kind: 'none',
        length: 8,
        expected_length: 8,
        packets_expected: 1,
        packets_received: 1,
        frame_count: 1,
        retransmit_count: 0,
        conflicting_packets: 0,
        data: '0102030405060708',
      })),
      has_more: false,
      scan_limited: false,
      cursor_at_ns: null,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
      skipped_non_j1939_frames: 0,
      ...overrides,
    });

    const ctrl = createCanQueryController(mockClient, { pageSize: 5 });
    ctrl.setRun('run-1');

    // 1. Raw multi-hop scan active -> setRun('run-2') -> late hop 2 resolution & error discarded
    const rawRun1 = ctrl.queryLatest();
    expect(rawPending).toHaveLength(1);
    rawPending[0].resolve({
      retention: makeRetention(),
      networks: ['J1939_CAN'],
      items: [makeQueryItem(50)],
      has_more: true,
      scan_limited: true,
      cursor_seq: 50,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 4,
      requested_evicted: false,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(rawPending).toHaveLength(2);
    expect(ctrl.state().progress?.active).toBe(true);

    ctrl.setRun('run-2');
    expect(ctrl.state().runId).toBe('run-2');
    expect(ctrl.state().frames).toEqual([]);
    expect(ctrl.state().loading).toBe(false);
    expect(ctrl.state().progress).toBeNull();

    const rawRun2 = ctrl.queryLatest();
    expect(rawPending).toHaveLength(3);
    expect(rawPending[2].runId).toBe('run-2');

    // Resolve stale run-1 hop 2 late -> must NOT pollute run-2
    rawPending[1].resolve({
      retention: makeRetention(),
      networks: ['J1939_CAN'],
      items: [makeQueryItem(10)],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 4,
      requested_evicted: false,
    });
    await rawRun1;
    expect(ctrl.state().frames).toEqual([]);
    expect(ctrl.state().loading).toBe(true);

    // Resolve run-2 cleanly
    rawPending[2].resolve({
      retention: makeRetention(),
      networks: ['J1939_CAN'],
      items: [makeQueryItem(200)],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
    });
    await rawRun2;
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([200]);
    expect(ctrl.state().error).toBeNull();

    // 2. Raw jumpToTime with contextBefore: returnToLive() mid-beforeScan discards late response
    const jumpP = ctrl.jumpToTime(100, { contextBefore: 2 });
    expect(rawPending).toHaveLength(4);
    expect(rawPending[3].direction).toBe('forward');
    rawPending[3].resolve({
      retention: makeRetention({ oldest_seq: 1, latest_seq: 500 }),
      networks: ['J1939_CAN'],
      items: [makeQueryItem(100, 100)],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(rawPending).toHaveLength(5);
    expect(rawPending[4].direction).toBe('backward');

    ctrl.returnToLive();
    expect(ctrl.state().mode).toBe('live');
    expect(ctrl.state().frames).toEqual([]);
    rawPending[4].resolve({
      retention: makeRetention({ oldest_seq: 1, latest_seq: 500 }),
      networks: ['J1939_CAN'],
      items: [makeQueryItem(98, 98), makeQueryItem(99, 99)],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
    });
    await jumpP;
    expect(ctrl.state().mode).toBe('live');
    expect(ctrl.state().frames).toEqual([]);
    expect(ctrl.state().loading).toBe(false);

    // 3. J1939 active multi-hop scan -> cancelJ1939() keeps partial and ignores late rejection
    const jCancelP = ctrl.queryJ1939Latest();
    expect(j1939Pending).toHaveLength(1);
    j1939Pending[0].resolve(
      makeJ1939Resp([80], {
        has_more: true,
        scan_limited: true,
        cursor_at_ns: 80_000_000,
        cursor_seq: 80,
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(j1939Pending).toHaveLength(2);
    expect(ctrl.state().j1939Progress?.active).toBe(true);
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([80]);

    ctrl.cancelJ1939();
    expect(ctrl.state().j1939Loading).toBe(false);
    expect(ctrl.state().j1939Progress).toBeNull();
    j1939Pending[1].reject(new Error('late cancelled error'));
    await jCancelP;
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([80]);
    expect(ctrl.state().j1939Error).toBeNull();

    // 4. J1939 active scan -> setRun('run-3') -> late resolution and rejection both discarded
    const jStaleResP = ctrl.queryJ1939Latest();
    expect(j1939Pending).toHaveLength(3);
    ctrl.setRun('run-3');
    expect(ctrl.state().runId).toBe('run-3');
    expect(ctrl.state().j1939Messages).toEqual([]);
    expect(ctrl.state().j1939Loaded).toBe(false);

    j1939Pending[2].resolve(makeJ1939Resp([999]));
    await jStaleResP;
    expect(ctrl.state().j1939Messages).toEqual([]);
    expect(ctrl.state().j1939Loaded).toBe(false);

    const jRun3ErrP = ctrl.queryJ1939Latest();
    expect(j1939Pending).toHaveLength(4);
    ctrl.setRun(null);
    j1939Pending[3].reject(new Error('stale run-3 failure'));
    await jRun3ErrP;
    expect(ctrl.state().runId).toBeNull();
    expect(ctrl.state().j1939Error).toBeNull();

    ctrl.dispose();
  });

  it('retains jump targets across jumpToTime (raw & J1939 with excess contextBefore) and jumpToSeq (trim + backward fallback)', async () => {
    const rawCalls: Record<string, unknown>[] = [];
    const j1939Calls: Record<string, unknown>[] = [];
    let seqFallbackMode = false;

    const makeJ1939Item = (seq: number, atMs: number): CanJ1939MessageItem => ({
      seq,
      first_seq: seq,
      last_seq: seq,
      at_ns: Math.round(atMs * 1_000_000),
      at_ms: atMs,
      started_at_ns: Math.round(atMs * 1_000_000),
      started_at_ms: atMs,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN0',
      transport: 'single',
      status: 'complete',
      abort_reason: 0,
      priority: 3,
      pgn: 0xf004,
      pgn_hex: '0x0F004',
      pdu1: false,
      sa: 0,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none',
      length: 8,
      expected_length: 8,
      packets_expected: 1,
      packets_received: 1,
      frame_count: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '0102030405060708',
    });

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params = {}) {
        rawCalls.push({ ...params });
        if (seqFallbackMode) {
          if (params.direction === 'forward') {
            return {
              retention: makeRetention({ oldest_seq: 1, latest_seq: 30 }),
              networks: ['J1939_CAN'],
              items: [],
              has_more: false,
              scan_limited: false,
              cursor_seq: null,
              scanned_chunks: 1,
              skipped_chunks: 0,
              total_chunks_in_range: 1,
              requested_evicted: false,
            };
          }
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 30 }),
            networks: ['J1939_CAN'],
            items: [makeQueryItem(28, 280), makeQueryItem(29, 290), makeQueryItem(30, 300)],
            has_more: true,
            scan_limited: false,
            cursor_seq: 28,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 2,
            requested_evicted: false,
          };
        }
        if (params.direction === 'forward' && params.from_ms !== undefined) {
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
            networks: ['J1939_CAN'],
            items: [makeQueryItem(20, 500), makeQueryItem(21, 510), makeQueryItem(22, 520)],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 2,
            requested_evicted: false,
          };
        }
        if (params.direction === 'forward' && params.after_seq !== undefined) {
          // jumpToSeq(50, { contextBefore: 2 }) -> after_seq=47, returns 5 frames exceeding maxWindowRows=4
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
            networks: ['J1939_CAN'],
            items: [48, 49, 50, 51, 52].map((s) => makeQueryItem(s, s * 10)),
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 2,
            requested_evicted: false,
          };
        }
        // Backward contextBefore returns 5 items (> beforeBudget=3) to test target retention + bounding
        return {
          retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
          networks: ['J1939_CAN'],
          items: [15, 16, 17, 18, 19].map((s) => makeQueryItem(s, s * 20)),
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
        };
      },
      async queryCanJ1939Messages(_runId, params = {}) {
        j1939Calls.push({ ...params });
        if (params.direction === 'forward') {
          return {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
            networks: ['CAN0'],
            items: [makeJ1939Item(20, 500), makeJ1939Item(21, 510), makeJ1939Item(22, 520)],
            has_more: false,
            scan_limited: false,
            cursor_at_ns: null,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 2,
            requested_evicted: false,
            skipped_non_j1939_frames: 1,
          };
        }
        return {
          retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
          networks: ['CAN0'],
          items: [15, 16, 17, 18, 19].map((s) => makeJ1939Item(s, s * 20)),
          has_more: false,
          scan_limited: false,
          cursor_at_ns: null,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
          skipped_non_j1939_frames: 2,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient, { maxWindowRows: 4, pageSize: 6 });
    ctrl.setRun('run-target-retention');

    // 1. Raw jumpToTime(500, { contextBefore: 3 }): beforeBudget=3 bounds [15..19] to [17..19];
    // merged [17..22] trims newer [21, 22] so target seq 20 stays in window [17, 18, 19, 20].
    await ctrl.jumpToTime(500, { contextBefore: 3 });
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([17, 18, 19, 20]);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().hasNewer).toBe(true);

    // 2. J1939 jumpJ1939ToTime(500, { contextBefore: 3 }): symmetric target retention + skipped count sum
    await ctrl.jumpJ1939ToTime(500, { contextBefore: 3 });
    expect(j1939Calls).toHaveLength(2);
    expect(j1939Calls[0]).toMatchObject({ direction: 'forward', from_ms: 500, limit: 3 });
    expect(j1939Calls[1]).toMatchObject({
      direction: 'backward',
      before_at_ns: 500_000_000,
      before_seq: 20,
      limit: 3,
    });
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([17, 18, 19, 20]);
    expect(ctrl.state().j1939HasOlder).toBe(true);
    expect(ctrl.state().j1939HasNewer).toBe(true);
    expect(ctrl.state().j1939SkippedNonJ1939Frames).toBe(3);

    // 3. Raw jumpToSeq(50, { contextBefore: 2 }): retains seq 50 within maxWindowRows=4 -> [48, 49, 50, 51]
    await ctrl.jumpToSeq(50, { contextBefore: 2 });
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([48, 49, 50, 51]);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().hasNewer).toBe(true);

    // 4. Raw jumpToSeq(50) when forward is empty falls back backward with before_seq = 51
    rawCalls.length = 0;
    seqFallbackMode = true;
    await ctrl.jumpToSeq(50, { contextBefore: 2 });
    expect(rawCalls[0]).toMatchObject({ direction: 'forward', after_seq: 47 });
    expect(rawCalls[1]).toMatchObject({ direction: 'backward', before_seq: 51 });
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([28, 29, 30]);
    expect(ctrl.state().hasOlder).toBe(true);
    expect(ctrl.state().hasNewer).toBe(false);

    ctrl.dispose();
  });

  it('classifies HTTP 400 vs 503 errors accurately across J1939 (unsupported, silent unavailable, generic) and Raw queries', async () => {
    let nextJ1939Outcome: { kind: 'ok'; seq: number } | { kind: 'throw'; error: unknown } = {
      kind: 'ok',
      seq: 1,
    };
    let nextRawError: unknown = null;

    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
      async queryCanFrames() {
        if (nextRawError !== null) throw nextRawError;
        return {
          retention: makeRetention(),
          networks: ['CAN0'],
          items: [makeQueryItem(1)],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        };
      },
      async queryCanJ1939Messages() {
        if (nextJ1939Outcome.kind === 'throw') throw nextJ1939Outcome.error;
        const seq = nextJ1939Outcome.seq;
        return {
          retention: makeRetention(),
          networks: ['CAN1'],
          items: [
            {
              seq,
              first_seq: seq,
              last_seq: seq,
              at_ns: seq * 1_000_000,
              at_ms: seq,
              started_at_ns: seq * 1_000_000,
              started_at_ms: seq,
              ack_at_ns: null,
              ack_at_ms: null,
              network: 'CAN1',
              transport: 'single',
              status: 'complete',
              abort_reason: 0,
              priority: 3,
              pgn: 0xf004,
              pgn_hex: '0x0F004',
              pdu1: false,
              sa: 0,
              sa_hex: '0x00',
              da: null,
              da_hex: null,
              da_kind: 'none',
              length: 8,
              expected_length: 8,
              packets_expected: 1,
              packets_received: 1,
              frame_count: 1,
              retransmit_count: 0,
              conflicting_packets: 0,
              data: '0102030405060708',
            },
          ],
          has_more: false,
          scan_limited: false,
          cursor_at_ns: null,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        };
      },
    };

    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-errors');

    // 1. J1939 HTTP 400 unsupported with explicit reason -> degraded mode, no generic error
    nextJ1939Outcome = {
      kind: 'throw',
      error: new HttpError(400, 'Bad Request', {
        code: 'unsupported',
        message: 'connecting',
        reason: 'grpc-connecting',
      }),
    };
    await ctrl.queryJ1939Latest();
    expect(ctrl.state().j1939Unsupported).toBe(true);
    expect(ctrl.state().j1939UnsupportedReason).toBe('grpc-connecting');
    expect(ctrl.state().j1939Error).toBeNull();

    // 2. J1939 HTTP 400 unsupported without reason -> defaults to 'unsupported-backend'
    nextJ1939Outcome = {
      kind: 'throw',
      error: new HttpError(400, 'Bad Request', {
        code: 'unsupported',
        message: 'not supported',
      }),
    };
    await ctrl.queryJ1939Latest();
    expect(ctrl.state().j1939Unsupported).toBe(true);
    expect(ctrl.state().j1939UnsupportedReason).toBe('unsupported-backend');
    expect(ctrl.state().j1939Error).toBeNull();

    // 3. J1939 HTTP 400 with a different code (e.g. invalid_param) -> generic j1939Error, NOT unsupported
    nextJ1939Outcome = {
      kind: 'throw',
      error: new HttpError(400, 'Bad Request', {
        code: 'invalid_param',
        message: 'invalid pgn filter',
      }),
    };
    await ctrl.queryJ1939Latest();
    expect(ctrl.state().j1939Unsupported).toBe(false);
    expect(ctrl.state().j1939UnsupportedReason).toBeNull();
    expect(ctrl.state().j1939Error).toContain('invalid pgn filter');

    // 4. J1939 HTTP 503 unavailable before first successful load (non-silent) -> surfaces j1939Error
    nextJ1939Outcome = {
      kind: 'throw',
      error: new HttpError(503, 'Service Unavailable', {
        code: 'unavailable',
        message: 'reconstructing cache',
      }),
    };
    await ctrl.queryJ1939Latest(undefined, { silent: true });
    expect(ctrl.state().j1939Loaded).toBe(false);
    expect(ctrl.state().j1939Unsupported).toBe(false);
    expect(ctrl.state().j1939Error).toContain('reconstructing cache');

    // 5. After successful load, silent HTTP 503 unavailable is swallowed without wiping existing rows
    nextJ1939Outcome = { kind: 'ok', seq: 42 };
    await ctrl.queryJ1939Latest();
    expect(ctrl.state().j1939Loaded).toBe(true);
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([42]);
    expect(ctrl.state().j1939Error).toBeNull();

    nextJ1939Outcome = {
      kind: 'throw',
      error: new HttpError(503, 'Service Unavailable', {
        code: 'unavailable',
        message: 'transient busy',
      }),
    };
    await ctrl.queryJ1939Latest(undefined, { silent: true });
    expect(ctrl.state().j1939Error).toBeNull();
    expect(ctrl.state().j1939Unsupported).toBe(false);
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([42]);

    // 6. Silent HTTP 503 with a different code (not 'unavailable') still surfaces j1939Error
    nextJ1939Outcome = {
      kind: 'throw',
      error: new HttpError(503, 'Service Unavailable', {
        code: 'overloaded',
        message: 'server overloaded',
      }),
    };
    await ctrl.queryJ1939Latest(undefined, { silent: true });
    expect(ctrl.state().j1939Error).toContain('server overloaded');
    expect(ctrl.state().j1939Unsupported).toBe(false);

    // 7. Non-silent HTTP 503 unavailable surfaces j1939Error
    nextJ1939Outcome = {
      kind: 'throw',
      error: new HttpError(503, 'Service Unavailable', {
        code: 'unavailable',
        message: 'control offline',
      }),
    };
    await ctrl.queryJ1939Latest();
    expect(ctrl.state().j1939Error).toContain('control offline');
    expect(ctrl.state().j1939Unsupported).toBe(false);

    // 8. Raw HTTP 400 and 503 surface via error and never mutate j1939Unsupported
    nextRawError = new HttpError(400, 'Bad Request', {
      code: 'unsupported',
      message: 'raw 400 problem',
    });
    await ctrl.queryLatest();
    expect(ctrl.state().error).toContain('raw 400 problem');
    expect(ctrl.state().loading).toBe(false);
    expect(ctrl.state().j1939Unsupported).toBe(false);

    nextRawError = new HttpError(503, 'Service Unavailable', {
      code: 'unavailable',
      message: 'raw 503 problem',
    });
    await ctrl.queryLatest();
    expect(ctrl.state().error).toContain('raw 503 problem');
    expect(ctrl.state().loading).toBe(false);
    expect(ctrl.state().j1939Unsupported).toBe(false);

    ctrl.dispose();
  });

  it('serializes and preserves can_id_prefix across frames and buckets queries (Arch F6)', async () => {
    expect(
      buildCanFramesQueryPath('run-1', {
        can_id_prefix: '  0x123 ',
        extended: true,
        direction: 'backward',
        limit: 500,
      }),
    ).toBe(
      'api/runs/run-1/can/frames?can_id_prefix=0x123&extended=true&direction=backward&limit=500',
    );
    expect(
      buildCanBucketsQueryPath('run-1', {
        can_id_prefix: '123',
        bucket_count: 120,
      }),
    ).toBe('api/runs/run-1/can/buckets?can_id_prefix=123&bucket_count=120');
    // Blank/whitespace can_id_prefix is omitted
    expect(buildCanFramesQueryPath('run-1', { can_id_prefix: '   ' })).toBe(
      'api/runs/run-1/can/frames',
    );

    const seenFrameFilters: (string | undefined)[] = [];
    const seenBucketFilters: (string | undefined)[] = [];
    const mockClient: CanQueryClient = {
      async getCanSummary() {
        throw new Error('unused');
      },
      async queryCanFrames(_runId, params) {
        seenFrameFilters.push(params?.can_id_prefix);
        return {
          retention: makeRetention({ retained_frames: 2, total_frames: 2, latest_seq: 2 }),
          networks: ['CAN0'],
          items: [makeQueryItem(1, 10.0), makeQueryItem(2, 20.0)],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        };
      },
      async getCanBuckets(_runId, params) {
        seenBucketFilters.push(params?.can_id_prefix);
        return {
          retention: makeRetention({ retained_frames: 2, total_frames: 2, latest_seq: 2 }),
          from_ns: 0,
          to_ns: 20_000_000,
          from_ms: 0,
          to_ms: 20,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        };
      },
    };
    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-prefix');
    await ctrl.queryLatest({ can_id_prefix: '  123 ' });
    await ctrl.loadBuckets({ can_id_prefix: ' 0123 ' });
    expect(seenFrameFilters).toEqual(['123']);
    expect(seenBucketFilters).toEqual(['0123']);
    expect(ctrl.state().filter.can_id_prefix).toBe('123');
    ctrl.dispose();
  });

  it('tracks symmetric j1939Mode transitions, j1939Refreshing during silent refreshes, cancelJ1939(), and returnToLive()', async () => {
    const pending: {
      params: Record<string, unknown>;
      signal: AbortSignal | undefined;
      resolve: (resp: CanJ1939MessagesResponse) => void;
      reject: (err: unknown) => void;
    }[] = [];

    const makeItem = (seq: number, atMs = seq * 10): CanJ1939MessageItem => ({
      seq,
      first_seq: seq,
      last_seq: seq,
      at_ns: Math.round(atMs * 1_000_000),
      at_ms: atMs,
      started_at_ns: Math.round(atMs * 1_000_000),
      started_at_ms: atMs,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN1',
      transport: 'single',
      status: 'complete',
      abort_reason: 0,
      priority: 3,
      pgn: 0xf004,
      pgn_hex: '0xF004',
      pdu1: false,
      sa: 0,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none',
      length: 8,
      expected_length: 8,
      packets_expected: 1,
      packets_received: 1,
      frame_count: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '0102030405060708',
    });

    const makeResp = (
      seqs: number[],
      overrides: Partial<CanJ1939MessagesResponse> = {},
    ): CanJ1939MessagesResponse => ({
      retention: makeRetention({ oldest_seq: 1, latest_seq: 100 }),
      networks: ['CAN1'],
      items: seqs.map((s) => makeItem(s)),
      has_more: false,
      scan_limited: false,
      cursor_at_ns: null,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
      skipped_non_j1939_frames: 0,
      ...overrides,
    });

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
      queryCanJ1939Messages(_runId, params = {}, options) {
        return new Promise<CanJ1939MessagesResponse>((resolve, reject) => {
          pending.push({ params: { ...params }, signal: options?.signal, resolve, reject });
        });
      },
    };

    const ctrl = createCanQueryController(mockClient, { pageSize: 5 });
    ctrl.setRun('run-j1939-mode');
    expect(ctrl.state().j1939Mode).toBe('live');
    expect(ctrl.state().j1939Refreshing).toBe(false);

    // 1. Non-silent queryJ1939Latest sets j1939Mode='live', j1939Loading=true, j1939Refreshing=true
    const p1 = ctrl.queryJ1939Latest();
    expect(ctrl.state().j1939Mode).toBe('live');
    expect(ctrl.state().j1939Loading).toBe(true);
    expect(ctrl.state().j1939Refreshing).toBe(true);
    pending[0].resolve(
      makeResp([10, 20], { has_more: true, cursor_at_ns: 100_000_000, cursor_seq: 10 }),
    );
    await p1;
    expect(ctrl.state().j1939Mode).toBe('live');
    expect(ctrl.state().j1939Loading).toBe(false);
    expect(ctrl.state().j1939Refreshing).toBe(false);
    expect(ctrl.state().j1939Loaded).toBe(true);

    // 2. Silent queryJ1939Latest keeps j1939Loading=false while setting j1939Refreshing=true;
    //    cancelJ1939() MUST clear j1939Refreshing=false and abort the request.
    const pSilentCancel = ctrl.queryJ1939Latest(undefined, { silent: true });
    expect(ctrl.state().j1939Mode).toBe('live');
    expect(ctrl.state().j1939Loading).toBe(false);
    expect(ctrl.state().j1939Refreshing).toBe(true);
    expect(pending[1].signal?.aborted).toBe(false);

    ctrl.cancelJ1939();
    expect(pending[1].signal?.aborted).toBe(true);
    expect(ctrl.state().j1939Refreshing).toBe(false);
    expect(ctrl.state().j1939Loading).toBe(false);
    pending[1].resolve(makeResp([30]));
    await pSilentCancel;
    expect(ctrl.state().j1939Messages.map((m) => m.seq)).toEqual([10, 20]);

    // 3. Silent queryJ1939Latest error (transient 503) clears j1939Refreshing=false
    const pSilentErr = ctrl.queryJ1939Latest(undefined, { silent: true });
    expect(ctrl.state().j1939Refreshing).toBe(true);
    pending[2].reject(
      new HttpError(503, 'Service Unavailable', { code: 'unavailable', message: 'busy' }),
    );
    await pSilentErr;
    expect(ctrl.state().j1939Refreshing).toBe(false);
    expect(ctrl.state().j1939Error).toBeNull();

    // 4. loadJ1939Older and loadJ1939Newer transition j1939Mode -> 'scrollback'
    const pOlder = ctrl.loadJ1939Older();
    expect(ctrl.state().j1939Mode).toBe('scrollback');
    expect(ctrl.state().j1939Loading).toBe(true);
    expect(ctrl.state().j1939Refreshing).toBe(false);
    pending[3].resolve(makeResp([5]));
    await pOlder;
    expect(ctrl.state().j1939Mode).toBe('scrollback');
    expect(ctrl.state().j1939Loading).toBe(false);

    const pNewer = ctrl.loadJ1939Newer();
    expect(ctrl.state().j1939Mode).toBe('scrollback');
    pending[4].resolve(makeResp([25]));
    await pNewer;
    expect(ctrl.state().j1939Mode).toBe('scrollback');

    // 5. queryJ1939Latest returns j1939Mode -> 'live'
    const pLatestAgain = ctrl.queryJ1939Latest(undefined, { silent: true });
    expect(ctrl.state().j1939Mode).toBe('live');
    expect(ctrl.state().j1939Refreshing).toBe(true);
    pending[5].resolve(makeResp([20, 25]));
    await pLatestAgain;
    expect(ctrl.state().j1939Mode).toBe('live');
    expect(ctrl.state().j1939Refreshing).toBe(false);

    // 6. jumpJ1939ToTime transitions j1939Mode -> 'scrollback'; returnToLive() aborts in-flight
    //    J1939 scan and resets j1939Mode/j1939Loading/j1939Refreshing/j1939Progress even when raw mode is already 'live'.
    expect(ctrl.state().mode).toBe('live');
    const pJump = ctrl.jumpJ1939ToTime(150);
    expect(ctrl.state().j1939Mode).toBe('scrollback');
    expect(ctrl.state().j1939Loading).toBe(true);
    expect(pending[6].signal?.aborted).toBe(false);

    ctrl.returnToLive();
    expect(pending[6].signal?.aborted).toBe(true);
    expect(ctrl.state().mode).toBe('live');
    expect(ctrl.state().j1939Mode).toBe('live');
    expect(ctrl.state().j1939Loading).toBe(false);
    expect(ctrl.state().j1939Refreshing).toBe(false);
    expect(ctrl.state().j1939Progress).toBeNull();
    // Late resolution of aborted jump is discarded
    pending[6].resolve(makeResp([99]));
    await pJump;
    expect(ctrl.state().j1939Mode).toBe('live');
    expect(ctrl.state().j1939Loading).toBe(false);

    // 7. returnToLive() while silent refresh is in flight also aborts and clears j1939Refreshing
    const pSilentBeforeReturn = ctrl.queryJ1939Latest(undefined, { silent: true });
    expect(ctrl.state().j1939Refreshing).toBe(true);
    ctrl.returnToLive();
    expect(pending[7].signal?.aborted).toBe(true);
    expect(ctrl.state().j1939Refreshing).toBe(false);
    pending[7].resolve(makeResp([88]));
    await pSilentBeforeReturn;
    expect(ctrl.state().j1939Refreshing).toBe(false);

    ctrl.dispose();
  });

  it('ignores initial live 0-frame summary retention so live counters are not shadowed, prevents stale regressions, and accepts closed 0-frame retention', async () => {
    const emptyLiveRetention = makeRetention({
      available: true,
      recording: true,
      closed: false,
      total_frames: 0,
      retained_frames: 0,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 0,
      latest_seq: 0,
      oldest_at_ns: null,
      latest_at_ns: null,
      oldest_ms: null,
      latest_ms: null,
    });
    const populatedRetention = makeRetention({
      total_frames: 42,
      retained_frames: 42,
      oldest_seq: 1,
      latest_seq: 42,
    });
    const closedZeroRetention = makeRetention({
      available: true,
      recording: false,
      closed: true,
      total_frames: 0,
      retained_frames: 0,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 0,
      latest_seq: 0,
      oldest_at_ns: null,
      latest_at_ns: null,
      oldest_ms: null,
      latest_ms: null,
    });

    let nextSummaryRetention: CanRetention = emptyLiveRetention;
    const mockClient: CanQueryClient = {
      async getCanSummary() {
        return { format: 1, retention: nextSummaryRetention, networks: [] };
      },
      async queryCanFrames() {
        return {
          retention: populatedRetention,
          networks: ['CAN0'],
          items: [makeQueryItem(42, 42)],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        };
      },
      async getCanBuckets() {
        throw new Error('unused');
      },
    };

    const ctrl = createCanQueryController(mockClient);
    ctrl.setRun('run-startup-0');

    // 1. Live 0-frame startup summary updates summaryFormat but keeps state().retention === null
    const summaryResp = await ctrl.refreshSummary();
    expect(summaryResp?.retention.total_frames).toBe(0);
    expect(ctrl.state().summaryFormat).toBe(1);
    expect(ctrl.state().retention).toBeNull();

    // 2. Populated query sets retention (total_frames = 42); a stale 0-frame or lower-seq summary never overwrites it
    await ctrl.queryLatest();
    expect(ctrl.state().retention?.total_frames).toBe(42);
    nextSummaryRetention = emptyLiveRetention;
    await ctrl.refreshSummary();
    expect(ctrl.state().retention?.total_frames).toBe(42);
    nextSummaryRetention = makeRetention({ total_frames: 10, retained_frames: 10, latest_seq: 10 });
    await ctrl.refreshSummary();
    expect(ctrl.state().retention?.total_frames).toBe(42);

    // 3. On an ended/closed 0-frame run, closed 0-frame retention IS published
    ctrl.setRun('run-closed-0');
    nextSummaryRetention = closedZeroRetention;
    await ctrl.refreshSummary();
    expect(ctrl.state().retention).toEqual(closedZeroRetention);

    ctrl.dispose();
  });
});

describe('CanQueryController effectiveTotalFrames, setJ1939LiveFollow (B-B2), and setInlineDecode', () => {
  it('tracks monotonic effectiveTotalFrames, auto-refreshes J1939 live follow without aborting manual navigation (B-B2), and ingests inline decode summaries', async () => {
    vi.useFakeTimers();
    try {
      const makeLiveSnap = (total: number): CanSnapshot => ({
        runId: 'run-live',
        visibility: 'recording',
        summary: {
          state: 'recording',
          reason: null,
          networks: ['J1939_CAN'],
          total_frames: total,
          kept_frames: total,
          oldest_seq: 1,
          latest_seq: total,
          ring_log_backed: true,
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        },
        monitor: null,
        ringLogBacked: true,
        serverTailEvicted: 0,
        droppedTotal: 0,
        frames: [],
        latest: [],
        latestOverflow: 0,
        maxAtMs: total,
        clientDropped: 0,
        clientEvicted: 0,
        watching: true,
        latestSeq: total,
      });
      let liveSnap = makeLiveSnap(50);
      const feedListeners = new Set<(snap: CanSnapshot) => void>();
      const liveFeed = {
        state: () => liveSnap,
        subscribe: (fn: (snap: CanSnapshot) => void) => {
          feedListeners.add(fn);
          return () => {
            feedListeners.delete(fn);
          };
        },
      };
      const emitFeedTotal = (total: number): void => {
        liveSnap = makeLiveSnap(total);
        for (const fn of feedListeners) fn(liveSnap);
      };

      const seenFramesDecode: (string | undefined)[] = [];
      const seenLatestDecode: (string | undefined)[] = [];
      const seenJ1939Decode: (string | undefined)[] = [];
      const pendingJ1939: {
        params: Record<string, unknown>;
        signal?: AbortSignal;
        resolve: (v: CanJ1939MessagesResponse) => void;
      }[] = [];

      const decodeCache = createCanRowDecodeCache();

      const mockClient: CanQueryClient = {
        async getCanSummary() {
          return {
            format: 1,
            retention: makeRetention({ total_frames: 60, retained_frames: 60, latest_seq: 60 }),
            networks: [],
          };
        },
        async queryCanFrames(_runId, params = {}) {
          seenFramesDecode.push(params.decode);
          return {
            retention: makeRetention({ total_frames: 75, retained_frames: 75, latest_seq: 75 }),
            networks: ['J1939_CAN'],
            items: [
              {
                ...makeQueryItem(75, 75),
                ...(params.decode === 'summary'
                  ? {
                      decode: {
                        status: 'decoded' as const,
                        transfer_status: null,
                        source_id: 'codec-1',
                        message_name: 'EEC1',
                        total_signals: 1,
                        error_count: 0,
                        signals: [
                          {
                            name: 'rpm',
                            state: 'valid' as const,
                            physical: 1200,
                            unit: 'rpm',
                            label: null,
                          },
                        ],
                      },
                    }
                  : {}),
              },
            ],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
            ...(params.decode === 'summary' ? { codec_revision: 4 } : {}),
          };
        },
        async getCanBuckets() {
          throw new Error('unused');
        },
        async getCanLatest(_runId, params = {}) {
          seenLatestDecode.push(params.decode);
          return {
            retention: makeRetention({ total_frames: 80, retained_frames: 80, latest_seq: 80 }),
            entries: [
              {
                latest: {
                  ...makeQueryItem(80, 80),
                  ...(params.decode === 'summary'
                    ? {
                        decode: {
                          status: 'decoded' as const,
                          transfer_status: null,
                          source_id: 'codec-1',
                          message_name: 'EEC1',
                          total_signals: 1,
                          error_count: 0,
                          signals: [
                            {
                              name: 'rpm',
                              state: 'valid' as const,
                              physical: 1500,
                              unit: 'rpm',
                              label: null,
                            },
                          ],
                        },
                      }
                    : {}),
                },
                prev_data: null,
                prev_dlc: null,
                count: 1,
                last_interval_ms: null,
                last_at_ms: 80,
              },
            ],
            overflow: 0,
            ...(params.decode === 'summary' ? { codec_revision: 4 } : {}),
          };
        },
        queryCanJ1939Messages(_runId, params = {}, options) {
          seenJ1939Decode.push(params.decode);
          return new Promise<CanJ1939MessagesResponse>((resolve) => {
            pendingJ1939.push({ params: { ...params }, signal: options?.signal, resolve });
          });
        },
      };

      const makeJ1939Item = (seq: number): CanJ1939MessageItem => ({
        seq,
        first_seq: seq,
        last_seq: seq,
        at_ns: seq * 1_000_000,
        at_ms: seq,
        started_at_ns: seq * 1_000_000,
        started_at_ms: seq,
        ack_at_ns: null,
        ack_at_ms: null,
        network: 'J1939_CAN',
        transport: 'single',
        status: 'complete',
        abort_reason: 0,
        priority: 3,
        pgn: 0xf004,
        pgn_hex: '0xF004',
        pdu1: false,
        sa: 0,
        sa_hex: '0x00',
        da: null,
        da_hex: null,
        da_kind: 'none',
        length: 8,
        expected_length: 8,
        packets_expected: 1,
        packets_received: 1,
        frame_count: 1,
        retransmit_count: 0,
        conflicting_packets: 0,
        data: '0102030405060708',
        decode: {
          status: 'decoded',
          transfer_status: null,
          source_id: 'codec-1',
          message_name: 'EEC1',
          total_signals: 1,
          error_count: 0,
          signals: [{ name: 'rpm', state: 'valid', physical: 1800, unit: 'rpm', label: null }],
        },
      });

      const makeJ1939Resp = (seq: number): CanJ1939MessagesResponse => ({
        retention: makeRetention({ total_frames: seq, retained_frames: seq, latest_seq: seq }),
        networks: ['J1939_CAN'],
        items: [makeJ1939Item(seq)],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
        codec_revision: 4,
      });

      const ctrl = createCanQueryController(mockClient, {
        liveFeed,
        decodeCache,
        j1939LiveRefreshMs: 100,
      });
      ctrl.setRun('run-live');

      // 1. effectiveTotalFrames tracks max(runTotalFrames, liveFeed, retention) monotonically
      expect(ctrl.effectiveTotalFrames(40)).toBe(50);
      expect(ctrl.effectiveTotalFrames(55)).toBe(55);
      await ctrl.refreshSummary();
      expect(ctrl.effectiveTotalFrames()).toBe(60);

      // 2. Inline decode passes decode=summary and populates decodeCache
      expect(buildCanFramesQueryPath('r1', { decode: 'summary' })).toBe(
        'api/runs/r1/can/frames?decode=summary',
      );
      expect(buildCanLatestPath('r1', { decode: 'summary' })).toBe(
        'api/runs/r1/can/latest?decode=summary',
      );
      expect(buildCanJ1939MessagesPath('r1', { decode: 'summary' })).toBe(
        'api/runs/r1/can/j1939/messages?decode=summary',
      );

      ctrl.setInlineDecode(true);
      await ctrl.queryLatest();
      await ctrl.loadLatest();
      expect(seenFramesDecode).toEqual(['summary']);
      expect(seenLatestDecode).toEqual(['summary']);
      expect(decodeCache.state().revision).toBe(4);
      expect(
        decodeCache.getFrame({
          network: 'J1939_CAN',
          id: 0x0cf00400,
          extended: true,
          rtr: false,
          fd: false,
          dataHex: '0102030405060708',
        })?.message_name,
      ).toBe('EEC1');

      // 3. J1939 live follow + B-B2 manual navigation snapshot guard
      const initJ1939 = ctrl.queryJ1939Latest();
      expect(pendingJ1939).toHaveLength(1);
      expect(seenJ1939Decode).toEqual(['summary']);
      pendingJ1939[0].resolve(makeJ1939Resp(85));
      await initJ1939;
      expect(decodeCache.getJ1939Message(makeJ1939Item(85))?.message_name).toBe('EEC1');

      ctrl.setJ1939LiveFollow({ enabled: true });
      emitFeedTotal(88);
      await vi.advanceTimersByTimeAsync(150);
      while (pendingJ1939.some((entry) => !entry.signal?.aborted)) {
        const last = pendingJ1939.at(-1)!;
        last.resolve(makeJ1939Resp(88));
        await vi.advanceTimersByTimeAsync(0);
        break;
      }

      // Start an explicit manual J1939 jump: live feed ticks MUST NOT abort it (Challenger fix B-B2)!
      const manualJump = ctrl.jumpJ1939ToTime(40);
      const countAtJump = pendingJ1939.length;
      const manualEntry = pendingJ1939.at(-1)!;
      emitFeedTotal(95);
      await vi.advanceTimersByTimeAsync(250);
      expect(manualEntry.signal?.aborted).toBe(false);
      expect(pendingJ1939).toHaveLength(countAtJump);

      manualEntry.resolve(makeJ1939Resp(90));
      await manualJump;
      expect(ctrl.state().j1939Mode).toBe('scrollback');

      ctrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves timelineReady terminal refresh across pre-timeline in-flight queryJ1939Latest and overlapping non-silent queries without materializing lazy frames getter (Finding B2)', async () => {
    vi.useFakeTimers();
    try {
      let lazyFramesMaterialized = 0;
      const makeLazySnap = (visibility: CanSnapshot['visibility']): CanSnapshot => ({
        runId: 'run-b2',
        visibility,
        summary: {
          state: visibility === 'ended' ? 'ended' : 'recording',
          reason: null,
          networks: ['J1939_CAN'],
          total_frames: 10,
          kept_frames: 10,
          oldest_seq: 1,
          latest_seq: 10,
          ring_log_backed: true,
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        },
        monitor: null,
        ringLogBacked: true,
        serverTailEvicted: 0,
        droppedTotal: 0,
        get frames(): readonly CanFrame[] {
          lazyFramesMaterialized += 1;
          return [];
        },
        latest: [],
        latestOverflow: 0,
        maxAtMs: 100,
        clientDropped: 0,
        clientEvicted: 0,
        watching: true,
        latestSeq: 10,
      });
      let feedSnap: CanSnapshot = makeLazySnap('ended');
      const listeners = new Set<(s: CanSnapshot) => void>();
      const liveFeed = {
        state: () => feedSnap,
        subscribe: (fn: (s: CanSnapshot) => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      };

      const pending: {
        signal?: AbortSignal;
        resolve: (v: CanJ1939MessagesResponse) => void;
        reject: (e: unknown) => void;
      }[] = [];
      const makeResp = (seq: number): CanJ1939MessagesResponse => ({
        retention: makeRetention({ total_frames: 10, retained_frames: 10, latest_seq: 10 }),
        networks: ['J1939_CAN'],
        items: [
          {
            seq,
            first_seq: seq,
            last_seq: seq,
            at_ns: seq * 1_000_000,
            at_ms: seq,
            started_at_ns: seq * 1_000_000,
            started_at_ms: seq,
            ack_at_ns: null,
            ack_at_ms: null,
            network: 'J1939_CAN',
            transport: 'single',
            status: 'complete',
            abort_reason: 0,
            priority: 3,
            pgn: 0xf004,
            pgn_hex: '0xF004',
            pdu1: false,
            sa: 0,
            sa_hex: '0x00',
            da: null,
            da_hex: null,
            da_kind: 'none',
            length: 8,
            expected_length: 8,
            packets_expected: 1,
            packets_received: 1,
            frame_count: 1,
            retransmit_count: 0,
            conflicting_packets: 0,
            data: '0102030405060708',
          },
        ],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
      });

      const mockClient: CanQueryClient = {
        async getCanSummary() {
          return { format: 1, retention: makeRetention(), networks: [] };
        },
        async queryCanFrames() {
          return {
            retention: makeRetention(),
            networks: [],
            items: [],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 0,
            skipped_chunks: 0,
            total_chunks_in_range: 0,
            requested_evicted: false,
          };
        },
        async getCanBuckets() {
          throw new Error('unused');
        },
        async getCanLatest() {
          return { retention: makeRetention(), entries: [], overflow: 0 };
        },
        queryCanJ1939Messages(_runId, _params, opts) {
          return new Promise((resolve, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => reject(new HttpError(0, 'aborted', null)),
              { once: true },
            );
            pending.push({ signal: opts?.signal, resolve, reject });
          });
        },
      };

      const ctrl = createCanQueryController(mockClient, { liveFeed, j1939LiveRefreshMs: 150 });
      ctrl.setRun('run-b2');
      expect(ctrl.effectiveTotalFrames()).toBe(10);
      expect(lazyFramesMaterialized).toBe(0);

      // 1. Pre-timeline queryJ1939Latest starts while timelineReady=false / follow not enabled yet
      const pPre = ctrl.queryJ1939Latest();
      expect(pending).toHaveLength(1);

      // timeline_url arrives mid-flight -> caller enables follow with timelineReady: true
      ctrl.setJ1939LiveFollow({ enabled: true, timelineReady: true, queryKey: 'all' });
      expect(pending).toHaveLength(1);

      // Pre-timeline query resolves with stale partial seq=5 -> terminal refresh MUST fire immediately!
      pending[0].resolve(makeResp(5));
      await pPre;
      expect(pending).toHaveLength(2);
      pending[1].resolve(makeResp(10));
      await vi.advanceTimersByTimeAsync(0);
      expect(ctrl.state().j1939Messages[0]?.seq).toBe(10);

      // 2. Overlapping non-silent queries (#1 superseded by #2): #1's .finally() MUST NOT wipe #2's snapshot
      ctrl.setJ1939LiveFollow({ enabled: false });
      feedSnap = makeLazySnap('recording');
      for (const fn of listeners) fn(feedSnap);

      const p1 = ctrl.queryJ1939Latest({ pgns: [0xf003] });
      const p2 = ctrl.queryJ1939Latest({ pgns: [0xf004] });
      await p1.catch(() => undefined);
      // #1 has now aborted and run its .finally(); enable live follow for #2 while #2 is still in flight
      ctrl.setJ1939LiveFollow({
        enabled: true,
        timelineReady: false,
        filter: { pgns: [0xf004] },
        queryKey: 'pgns:f004',
      });
      const countBeforeResolve2 = pending.length;
      pending.at(-1)!.resolve(makeResp(10));
      await p2;
      await vi.advanceTimersByTimeAsync(200);
      // Aligned to #2, so NO spurious 3rd query fired!
      expect(pending).toHaveLength(countBeforeResolve2);
      expect(lazyFramesMaterialized).toBe(0);

      ctrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
