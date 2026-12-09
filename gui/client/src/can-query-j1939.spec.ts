import { CanFrame, CanSnapshot } from './can';
import { createCanRowDecodeCache } from './can-decode-cache';
import { CanQueryClient, createCanQueryController } from './can-query';
import { makeQueryItem, makeRetention } from './can-query-test-helpers';
import { createClient } from './client';
import { HttpError, HttpRequest, HttpTransport } from './http';
import {
  CanJ1939MessageDetailResponse,
  CanJ1939MessageItem,
  CanJ1939MessagesResponse,
  buildCanFramesQueryPath,
  buildCanJ1939MessageDetailPath,
  buildCanJ1939MessagesPath,
  buildCanLatestPath,
  readCanJ1939MessageDetail,
  readCanJ1939Messages,
} from './protocol';

describe('createCanQueryController — J1939 paging, detail, and mode transitions', () => {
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
