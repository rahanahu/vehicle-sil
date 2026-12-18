import { CanQueryClient, createCanQueryController } from './can-query';
import {
  flushMicrotasks,
  makeFramesResp,
  makeJ1939MessagesResp,
  makeQueryItem,
  makeRetention,
} from './can-query-test-helpers';
import { createClient } from './client';
import { HttpError, HttpRequest, HttpTransport } from './http';
import { queryItemToCanFrame } from './can-public';
import {
  CanBucketsResponse,
  CanFramesQueryResponse,
  CanJ1939MessageItem,
  CanJ1939MessagesResponse,
  CanRetention,
  CanRunSummaryResponse,
  buildCanBucketsQueryPath,
  buildCanFramesQueryPath,
  buildCanSummaryPath,
  readCanBuckets,
  readCanFramesQuery,
  readCanRunSummary,
} from './protocol';

describe('createCanQueryController — cross-mode lifetime, retention, and error guarantees', () => {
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
        at_ns: BigInt(seq * 1_000_000),
        at_ms: seq,
        started_at_ns: BigInt(seq * 1_000_000),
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
    rawPending[0].resolve(
      makeFramesResp([makeQueryItem(50)], {
        has_more: true,
        scan_limited: true,
        cursor_seq: 50,
        total_chunks_in_range: 4,
      }),
    );
    await flushMicrotasks();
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
    rawPending[1].resolve(makeFramesResp([makeQueryItem(10)], { total_chunks_in_range: 4 }));
    await rawRun1;
    expect(ctrl.state().frames).toEqual([]);
    expect(ctrl.state().loading).toBe(true);

    // Resolve run-2 cleanly
    rawPending[2].resolve(makeFramesResp([makeQueryItem(200)]));
    await rawRun2;
    expect(ctrl.state().frames.map((f) => f.seq)).toEqual([200]);
    expect(ctrl.state().error).toBeNull();

    // 2. Raw jumpToTime with contextBefore: returnToLive() mid-beforeScan discards late response
    const jumpP = ctrl.jumpToTime(100, { contextBefore: 2 });
    expect(rawPending).toHaveLength(4);
    expect(rawPending[3].direction).toBe('forward');
    rawPending[3].resolve(
      makeFramesResp([makeQueryItem(100, 100)], {
        retention: makeRetention({ oldest_seq: 1, latest_seq: 500 }),
      }),
    );
    await flushMicrotasks();
    expect(rawPending).toHaveLength(5);
    expect(rawPending[4].direction).toBe('backward');

    ctrl.returnToLive();
    expect(ctrl.state().mode).toBe('live');
    expect(ctrl.state().frames).toEqual([]);
    rawPending[4].resolve(
      makeFramesResp([makeQueryItem(98, 98), makeQueryItem(99, 99)], {
        retention: makeRetention({ oldest_seq: 1, latest_seq: 500 }),
      }),
    );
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
        cursor_at_ns: 80_000_000n,
        cursor_seq: 80,
      }),
    );
    await flushMicrotasks();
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
      at_ns: BigInt(Math.round(atMs * 1_000_000)),
      at_ms: atMs,
      started_at_ns: BigInt(Math.round(atMs * 1_000_000)),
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
            return makeFramesResp([], {
              retention: makeRetention({ oldest_seq: 1, latest_seq: 30 }),
            });
          }
          return makeFramesResp(
            [makeQueryItem(28, 280), makeQueryItem(29, 290), makeQueryItem(30, 300)],
            {
              retention: makeRetention({ oldest_seq: 1, latest_seq: 30 }),
              has_more: true,
              cursor_seq: 28,
              total_chunks_in_range: 2,
            },
          );
        }
        if (params.direction === 'forward' && params.from_ms !== undefined) {
          return makeFramesResp(
            [makeQueryItem(20, 500), makeQueryItem(21, 510), makeQueryItem(22, 520)],
            {
              retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
              total_chunks_in_range: 2,
            },
          );
        }
        if (params.direction === 'forward' && params.after_seq !== undefined) {
          // jumpToSeq(50, { contextBefore: 2 }) -> after_seq=47, returns 5 frames exceeding maxWindowRows=4
          return makeFramesResp(
            [48, 49, 50, 51, 52].map((s) => makeQueryItem(s, s * 10)),
            {
              retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
              total_chunks_in_range: 2,
            },
          );
        }
        // Backward contextBefore returns 5 items (> beforeBudget=3) to test target retention + bounding
        return makeFramesResp(
          [15, 16, 17, 18, 19].map((s) => makeQueryItem(s, s * 20)),
          {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
            total_chunks_in_range: 2,
          },
        );
      },
      async queryCanJ1939Messages(_runId, params = {}) {
        j1939Calls.push({ ...params });
        if (params.direction === 'forward') {
          return makeJ1939MessagesResp(
            [makeJ1939Item(20, 500), makeJ1939Item(21, 510), makeJ1939Item(22, 520)],
            {
              retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
              networks: ['CAN0'],
              total_chunks_in_range: 2,
              skipped_non_j1939_frames: 1,
            },
          );
        }
        return makeJ1939MessagesResp(
          [15, 16, 17, 18, 19].map((s) => makeJ1939Item(s, s * 20)),
          {
            retention: makeRetention({ oldest_seq: 1, latest_seq: 200 }),
            networks: ['CAN0'],
            total_chunks_in_range: 2,
            skipped_non_j1939_frames: 2,
          },
        );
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
      before_at_ns: 500_000_000n,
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
        return makeFramesResp([makeQueryItem(1)], { networks: ['CAN0'] });
      },
      async queryCanJ1939Messages() {
        if (nextJ1939Outcome.kind === 'throw') throw nextJ1939Outcome.error;
        const seq = nextJ1939Outcome.seq;
        return makeJ1939MessagesResp([
          {
            seq,
            first_seq: seq,
            last_seq: seq,
            at_ns: BigInt(seq * 1_000_000),
            at_ms: seq,
            started_at_ns: BigInt(seq * 1_000_000),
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
        ]);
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
        return makeFramesResp([makeQueryItem(42, 42)], {
          retention: populatedRetention,
          networks: ['CAN0'],
        });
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

describe('queryItemToCanFrame & CAN REST protocol builders/readers', () => {
  it('converts a CanQueryFrameItem into a lazy bit-packed CanFrame across standard, extended, RTR, FD, and empty-network cases', () => {
    const ext = queryItemToCanFrame(makeQueryItem(42, 12.5));
    expect(ext).toMatchObject({
      seq: 42,
      atMs: 12.5,
      deltaMs: null,
      network: 'J1939_CAN',
      id: 0x0cf00400,
      idHex: '0x0CF00400',
      extended: true,
      rtr: false,
      fd: false,
      dlc: 8,
      dataHex: '0102030405060708',
      dataSpaced: '01 02 03 04 05 06 07 08',
    });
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
    expect(stdRtrFd).toMatchObject({
      network: '',
      deltaMs: 1.5,
      idHex: '0x123',
      extended: false,
      rtr: true,
      fd: true,
      j1939: null,
    });

    const interned = queryItemToCanFrame(
      { ...makeQueryItem(9, 4.0), network: 'CAN1' },
      { deltaMs: 0.5, networkTable: ['CAN0', 'CAN1'], netIdx: 1 },
    );
    expect(interned).toMatchObject({ network: 'CAN1', deltaMs: 0.5 });
  });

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
          dropped_from_ns: 0n,
          dropped_before_ns: 12_000_000n,
          dropped_from_ms: 0,
          dropped_before_ms: 12,
        },
      ],
    };
    const framesPayload: CanFramesQueryResponse = makeFramesResp(
      [makeQueryItem(10), makeQueryItem(11)],
      { has_more: true, cursor_seq: 11, skipped_chunks: 4, total_chunks_in_range: 5 },
    );
    const bucketsPayload: CanBucketsResponse = {
      retention: makeRetention(),
      from_ns: 0n,
      to_ns: 1_000_000_000n,
      from_ms: 0,
      to_ms: 1_000,
      buckets: [
        {
          from_ns: 0n,
          to_ns: 499_999_999n,
          from_ms: 0,
          to_ms: 499.999999,
          count: 400,
          first_seq: 1,
          last_seq: 400,
        },
        {
          from_ns: 500_000_000n,
          to_ns: 1_000_000_000n,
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
    const client = createClient({ baseUrl: 'http://127.0.0.1:8765/', token: 'tok', http });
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
    expect(requests.every((r) => r.signal instanceof AbortSignal && !r.signal.aborted)).toBe(true);
    let inFlightReq: HttpRequest | undefined;
    const acInFlight = new AbortController();
    const client2 = createClient({
      baseUrl: 'http://127.0.0.1:8765/',
      token: 'tok',
      http: (req, done) => {
        inFlightReq = req;
        req.signal?.addEventListener(
          'abort',
          () => done({ ok: false, error: new HttpError(0, 'aborted', null) }),
          { once: true },
        );
      },
    });
    const abortedCall = client2.getCanSummary('run-1', { signal: acInFlight.signal });
    expect(inFlightReq?.signal?.aborted).toBe(false);
    acInFlight.abort();
    expect(inFlightReq?.signal?.aborted).toBe(true);
    await expect(abortedCall).rejects.toThrow();
    client2.close();

    expect(() => readCanRunSummary({ format: 1 })).toThrow();
    expect(() => readCanFramesQuery({ items: 'bad' })).toThrow();
    expect(() => readCanBuckets({ buckets: [] })).toThrow();
    client.close();
  });
});
