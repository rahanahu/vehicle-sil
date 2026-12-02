import { CAN_FLAG_EXTENDED, CanFrame, createLazyCanFrame } from './can';
import { CanQueryClient, CanQueryProgress, createCanQueryController } from './can-query';
import { createClient } from './client';
import { HttpError, HttpRequest, HttpTransport } from './http';
import {
  CanBucketsResponse,
  CanFramesQueryResponse,
  CanQueryFrameItem,
  CanRetention,
  CanRunSummaryResponse,
  buildCanBucketsQueryPath,
  buildCanFramesQueryPath,
  buildCanSummaryPath,
  readCanBuckets,
  readCanFramesQuery,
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
});
