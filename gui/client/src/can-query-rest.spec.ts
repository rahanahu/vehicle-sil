import { makeQueryItem, makeRetention } from './can-query-test-helpers';
import { createClient } from './client';
import { HttpError, HttpRequest, HttpTransport } from './http';
import { queryItemToCanFrame } from './index';
import {
  CanBucketsResponse,
  CanFramesQueryResponse,
  CanRunSummaryResponse,
  buildCanBucketsQueryPath,
  buildCanFramesQueryPath,
  buildCanSummaryPath,
  readCanBuckets,
  readCanFramesQuery,
  readCanRunSummary,
} from './protocol';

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
