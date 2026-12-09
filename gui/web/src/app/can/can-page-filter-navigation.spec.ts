import { HttpTestingController } from '@angular/common/http/testing';
import { convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { LIVE_UPDATE_THROTTLE_MS } from './can-page';
import { createCanPageHarness } from './can-page-test-harness';

describe('CanPage deep history, filter timers, run switching & J1939/Raw navigation', () => {
  const harness = createCanPageHarness();
  const {
    el,
    byId,
    rows,
    settle,
    makeCanSession: makeSession,
    sendCodecRunHello: sendHello,
    sendCodecRunFrames: sendFrames,
    codecListPayload,
  } = harness;
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let queryParams$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  beforeEach(async () => {
    await harness.setup();
    ({ fake, httpMock, queryParams$ } = harness);
  });

  afterEach(() => {
    harness.teardown('full');
  });

  it('cancels pending serverFilterTimer on direct live Run A -> Run B switch without timer leak', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-a', true);
    sendFrames([[1, 10, 0, 0x123, 0, 2, '1122']], 'run-a');
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    const deepRetention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: false,
      max_bytes: 1_048_576,
      retained_bytes: 40_000,
      chunk_count: 10,
      total_frames: 5000,
      retained_frames: 5000,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 5000,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 500_000_000,
      oldest_ms: 1,
      latest_ms: 500,
    };
    const netSummary = (total: number) => [
      {
        name: 'CAN1',
        total_frames: total,
        dropped_frames: 0,
        untimed_dropped: 0,
        dropped_from_ns: null,
        dropped_before_ns: null,
        dropped_from_ms: null,
        dropped_before_ms: null,
      },
    ];
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-a/can/'))) {
      if (req.request.url.includes('/can/summary')) {
        req.flush({
          format: 1,
          retention: deepRetention,
          networks: netSummary(5000),
        });
      } else if (req.request.url.includes('/can/buckets')) {
        req.flush({
          retention: deepRetention,
          from_ns: 1_000_000,
          to_ns: 500_000_000,
          from_ms: 1,
          to_ms: 500,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();

    // Edit CAN ID filter on deep run-a -> schedules 150 ms debounced serverFilterTimer
    const idInput = byId<HTMLInputElement>('filter-can-id')!;
    idInput.value = '123';
    idInput.dispatchEvent(new Event('input'));
    await settle();

    // Before 150 ms expires (20 ms + BATCH_MS=100 ms = 120 ms < 150 ms), switch directly to live run-b and flush Angular effects
    await vi.advanceTimersByTimeAsync(20);
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().send({
      type: 'session',
      stream_seq: 3,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      session: makeSession('run-b', true),
    });
    sendFrames([[1, 10, 0, 0x123, 0, 2, '3344']], 'run-b');
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    // Advance well past run-a's original 150 ms debounce window
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    // Flush run-b overview requests; neither run-a nor run-b may receive a leaked /can/frames query
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-b/can/'))) {
      if (req.request.url.includes('/can/summary')) {
        req.flush({
          format: 1,
          retention: { ...deepRetention, total_frames: 1, retained_frames: 1, latest_seq: 1 },
          networks: netSummary(1),
        });
      } else if (req.request.url.includes('/can/buckets')) {
        req.flush({
          retention: { ...deepRetention, total_frames: 1, retained_frames: 1, latest_seq: 1 },
          from_ns: 10_000_000,
          to_ns: 10_000_000,
          from_ms: 10,
          to_ms: 10,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();

    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-a/can/frames'));
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-b/can/frames'));
  });

  it('switches Trace -> Latest in J1939 reconstructed mode without triggering Raw queryLatest or pausing follow', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-j1939-tab', true);
    sendFrames([[1, 10, 0, 0x0cf00400, 1, 8, '1122334455667788']], 'run-j1939-tab');
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    const deepRetention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: false,
      max_bytes: 1_048_576,
      retained_bytes: 40_000,
      chunk_count: 10,
      total_frames: 5000,
      retained_frames: 5000,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 5000,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 500_000_000,
      oldest_ms: 1,
      latest_ms: 500,
    };
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-j1939-tab/can/'))) {
      if (req.request.url.includes('/can/summary')) {
        req.flush({
          format: 1,
          retention: deepRetention,
          networks: [
            {
              name: 'CAN1',
              total_frames: 5000,
              dropped_frames: 0,
              untimed_dropped: 0,
              dropped_from_ns: null,
              dropped_before_ns: null,
              dropped_from_ms: null,
              dropped_before_ms: null,
            },
          ],
        });
      } else if (req.request.url.includes('/can/buckets')) {
        req.flush({
          retention: deepRetention,
          from_ns: 1_000_000,
          to_ns: 500_000_000,
          from_ms: 1,
          to_ms: 500,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();

    // Switch to J1939 mode in Trace view
    byId('mode-j1939')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-j1939-tab/can/'))) {
      if (req.request.url.includes('/can/j1939/messages')) {
        req.flush({
          retention: deepRetention,
          networks: ['CAN1'],
          items: [
            {
              seq: 1,
              at_ns: 10_000_000,
              at_ms: 10,
              started_at_ns: 10_000_000,
              started_at_ms: 10,
              ack_at_ns: null,
              ack_at_ms: null,
              network: 'CAN1',
              pgn: 0xf004,
              pgn_hex: '0xF004',
              sa: 0x00,
              sa_hex: '0x00',
              da: null,
              da_hex: null,
              da_kind: 'none',
              priority: 3,
              pdu1: false,
              transport: 'single',
              status: 'complete',
              abort_reason: 0,
              length: 8,
              expected_length: 8,
              data: '1122334455667788',
              first_seq: 1,
              last_seq: 1,
              frame_count: 1,
              packets_expected: 0,
              packets_received: 0,
              retransmit_count: 0,
              conflicting_packets: 0,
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
      } else if (req.request.url.includes('/can/buckets')) {
        req.flush({
          retention: deepRetention,
          from_ns: 1_000_000,
          to_ns: 500_000_000,
          from_ms: 1,
          to_ms: 500,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();
    expect(byId('can-trace-table')?.getAttribute('data-j1939-reconstructed')).toBe('true');

    // Enter an active J1939 PGN filter so reverting traceStreamMode() -> useReconstructedJ1939()
    // would have hasActiveFilters() === true and mis-fire Raw /can/frames or /can/buckets.
    const pgnInput = byId<HTMLInputElement>('filter-j1939-pgn')!;
    pgnInput.value = 'F004';
    pgnInput.dispatchEvent(new Event('input'));
    await settle();
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-j1939-tab/can/j1939/messages') &&
          r.url.includes('pgn_prefix=F004'),
      )
      .flush({
        retention: deepRetention,
        networks: ['CAN1'],
        items: [],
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
    await settle();

    // Switch Trace -> Latest in J1939 mode with active PGN filter
    byId('view-latest')!.click();
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    // Must fetch /can/latest, must NOT fire Raw /can/frames or /can/buckets, and must NOT pause follow!
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-j1939-tab/can/latest'))
      .flush({
        retention: deepRetention,
        overflow: 0,
        entries: [],
      });
    await settle();
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-j1939-tab/can/frames'));
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-j1939-tab/can/buckets'));
    expect(byId('can-paused-banner')).toBeNull();
    expect(byId('can-trace-table')).toBeNull();
    expect(byId('can-j1939-error')).toBeNull();
  });

  it('prevents slow silent J1939 refresh self-cancel, avoids redundant decode POSTs, and tracks j1939Mode scrollback', async () => {
    const codec1 = {
      id: 'codec-j1',
      network: 'CAN1',
      filename: 'j1939.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'j1939.yaml',
      message_count: 1,
      raw_count: 0,
      j1939_count: 1,
    };
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([codec1]));
    fake.last().open();
    sendHello('run-j1939-live', true);
    sendFrames([[1, 10, 0, 0x0cf00400, 1, 8, '1122334455667788']], 'run-j1939-live');
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    const baseRetention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: false,
      max_bytes: 1_048_576,
      retained_bytes: 256,
      chunk_count: 1,
      total_frames: 2,
      retained_frames: 2,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 2,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 20_000_000,
      oldest_ms: 10,
      latest_ms: 20,
    };
    const msg1 = {
      seq: 1,
      at_ns: 10_000_000,
      at_ms: 10,
      started_at_ns: 10_000_000,
      started_at_ms: 10,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN1',
      pgn: 0xf004,
      pgn_hex: '0xF004',
      sa: 0x00,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none' as const,
      priority: 3,
      pdu1: false,
      transport: 'single' as const,
      status: 'complete' as const,
      abort_reason: 0,
      length: 8,
      expected_length: 8,
      data: '1122334455667788',
      first_seq: 1,
      last_seq: 1,
      frame_count: 1,
      packets_expected: 0,
      packets_received: 0,
      retransmit_count: 0,
      conflicting_packets: 0,
    };
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-j1939-live/can/'))) {
      if (req.request.url.includes('/can/summary')) {
        req.flush({
          format: 1,
          retention: baseRetention,
          networks: [
            {
              name: 'CAN1',
              total_frames: 2,
              dropped_frames: 0,
              untimed_dropped: 0,
              dropped_from_ns: null,
              dropped_before_ns: null,
              dropped_from_ms: null,
              dropped_before_ms: null,
            },
          ],
        });
      } else if (req.request.url.includes('/can/buckets')) {
        req.flush({
          retention: baseRetention,
          from_ns: 10_000_000,
          to_ns: 20_000_000,
          from_ms: 10,
          to_ms: 20,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();

    byId('mode-j1939')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-j1939-live/can/'))) {
      if (req.request.url.includes('/can/buckets')) {
        req.flush({
          retention: baseRetention,
          from_ns: 10_000_000,
          to_ns: 20_000_000,
          from_ms: 10,
          to_ms: 20,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      } else if (req.request.url.includes('/can/j1939/messages')) {
        req.flush({
          retention: baseRetention,
          networks: ['CAN1'],
          items: [msg1],
          has_more: true,
          scan_limited: false,
          cursor_at_ns: 10_000_000,
          cursor_seq: 1,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        });
      }
    }
    await settle();

    // Select msg1 -> decodes ONCE and fetches detail
    rows()[0].click();
    await settle();
    httpMock.expectOne('api/runs/run-j1939-live/can/j1939/messages/1').flush({
      retention: baseRetention,
      message: msg1,
      frames: [],
      evicted: false,
      partial_frames_evicted: false,
    });
    httpMock.expectOne('api/can-codecs/decode').flush({
      status: 'matched',
      matched_count: 1,
      message_name: 'EEC1',
      definition: { codec_id: 'codec-j1', name: 'EEC1', pgn: 0xf004, length: 8 },
      signals: [{ name: 'EngineSpeed', raw: 1000, value: 125, unit: 'rpm', state: 'ok' }],
      error: null,
    });
    await settle();

    // Trigger silent live refresh (totalFrames 2 -> 3) and hold it pending > 150 ms while more frames arrive
    await vi.advanceTimersByTimeAsync(200);
    sendFrames(
      [
        [2, 20, 0, 0x0cf00400, 1, 8, '1122334455667788'],
        [3, 25, 0, 0x0cf00400, 1, 8, '1122334455667788'],
      ],
      'run-j1939-live',
    );
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-j1939-live/can/summary'),
    )) {
      r.flush({
        format: 1,
        retention: { ...baseRetention, total_frames: 3, retained_frames: 3, latest_seq: 3 },
        networks: [],
      });
    }
    const slowSilentReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-j1939-live/can/j1939/messages?'),
    );

    // More frames arrive 200 ms later (totalFrames 3 -> 4) while slowSilentReq is STILL pending
    await vi.advanceTimersByTimeAsync(200);
    sendFrames([[4, 30, 0, 0x0cf00400, 1, 8, '1122334455667788']], 'run-j1939-live');
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-j1939-live/can/summary'),
    )) {
      r.flush({
        format: 1,
        retention: { ...baseRetention, total_frames: 4, retained_frames: 4, latest_seq: 4 },
        networks: [],
      });
    }

    // j1939Refreshing guard must keep slowSilentReq alive (not aborted!) and not start a duplicate
    expect(slowSilentReq.cancelled).toBe(false);
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-j1939-live/can/j1939/messages?'));

    // Resolve slowSilentReq with a fresh object copy of unchanged msg1
    slowSilentReq.flush({
      retention: { ...baseRetention, total_frames: 3, retained_frames: 3, latest_seq: 3 },
      networks: ['CAN1'],
      items: [{ ...msg1 }],
      has_more: true,
      scan_limited: false,
      cursor_at_ns: 10_000_000,
      cursor_seq: 1,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 2,
      requested_evicted: false,
      skipped_non_j1939_frames: 0,
    });
    await settle();

    // activeDecodeTarget value equality must prevent re-POSTing decode for unchanged msg1!
    httpMock.expectNone('api/can-codecs/decode');

    // Once slowSilentReq finishes, j1939Refreshing clears and the follow-up refresh runs for frame #4
    const followUpReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-j1939-live/can/j1939/messages?'),
    );
    followUpReq.flush({
      retention: { ...baseRetention, total_frames: 4, retained_frames: 4, latest_seq: 4 },
      networks: ['CAN1'],
      items: [{ ...msg1 }],
      has_more: true,
      scan_limited: false,
      cursor_at_ns: 10_000_000,
      cursor_seq: 1,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 2,
      requested_evicted: false,
      skipped_non_j1939_frames: 0,
    });
    await settle();

    // j1939Mode scrollback SSOT: loadEarlier enters scrollback -> shows return-to-live-tail; clicking returns to live
    expect(byId('can-return-live-tail')).toBeNull();
    byId('can-load-earlier')!.click();
    await settle();
    expect(byId('can-return-live-tail')).not.toBeNull();
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-j1939-live/can/j1939/messages?'))
      .flush({
        retention: { ...baseRetention, total_frames: 3, retained_frames: 3, latest_seq: 3 },
        networks: ['CAN1'],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
      });
    await settle();
    expect(byId('can-return-live-tail')).not.toBeNull();

    byId('can-return-live-tail')!.click();
    await settle();
    expect(byId('can-return-live-tail')).toBeNull();
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-j1939-live/can/j1939/messages?'))
      .flush({
        retention: { ...baseRetention, total_frames: 3, retained_frames: 3, latest_seq: 3 },
        networks: ['CAN1'],
        items: [{ ...msg1 }],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
      });
    await settle();
  });

  it('issues server queryLatest for pre-entered filter when live run transitions from shallow to deep history', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-shallow-to-deep', true);
    sendFrames(
      [
        [1, 10, 0, 0x123, 0, 2, 'AABB'],
        [2, 20, 0, 0x456, 0, 2, 'CCDD'],
      ],
      'run-shallow-to-deep',
    );
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    const shallowRetention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: false,
      max_bytes: 1_048_576,
      retained_bytes: 256,
      chunk_count: 1,
      total_frames: 2,
      retained_frames: 2,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 2,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 20_000_000,
      oldest_ms: 10,
      latest_ms: 20,
    };
    const netSummary = (total: number) => [
      {
        name: 'CAN1',
        total_frames: total,
        dropped_frames: 0,
        untimed_dropped: 0,
        dropped_from_ns: null,
        dropped_before_ns: null,
        dropped_from_ms: null,
        dropped_before_ms: null,
      },
    ];
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-shallow-to-deep/can/'),
    )) {
      if (req.request.url.includes('/can/summary')) {
        req.flush({
          format: 1,
          retention: shallowRetention,
          networks: netSummary(2),
        });
      } else if (req.request.url.includes('/can/buckets')) {
        req.flush({
          retention: shallowRetention,
          from_ns: 10_000_000,
          to_ns: 20_000_000,
          from_ms: 10,
          to_ms: 20,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();

    // Enter CAN ID filter while shallow (< 4,000 frames) -> refreshes buckets only, no /can/frames
    const idInput = byId<HTMLInputElement>('filter-can-id')!;
    idInput.value = '123';
    idInput.dispatchEvent(new Event('input'));
    await settle();
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    const shallowBucketReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-shallow-to-deep/can/buckets'),
    );
    expect(shallowBucketReq.request.url).toContain('can_id_prefix=123');
    shallowBucketReq.flush({
      retention: shallowRetention,
      from_ns: 10_000_000,
      to_ns: 20_000_000,
      from_ms: 10,
      to_ms: 20,
      buckets: [],
      approximate: false,
      complete: true,
      cursor_seq: null,
    });
    await settle();
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-shallow-to-deep/can/frames'));

    // Exceed 4,000 frames (!deep -> deep): WS tail now only holds 0x456; early 0x123 is evicted from WS tail
    const deepRetention = {
      ...shallowRetention,
      chunk_count: 10,
      total_frames: 4_500,
      retained_frames: 4_500,
      latest_seq: 4_500,
      latest_at_ns: 450_000_000,
      latest_ms: 450,
    };
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-shallow-to-deep',
      networks: ['CAN1'],
      frames: [[4_500, 450, 0, 0x456, 0, 2, 'EEFF']],
      dropped: { total: 500, queue: 0, stream: 0, untimed: 0, buffer: 500, by_network: {} },
      client_dropped: 0,
      kept_frames: 4_000,
      oldest_seq: 501,
      latest_seq: 4_500,
      has_more: false,
    });
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-shallow-to-deep/can/summary'),
    )) {
      req.flush({
        format: 1,
        retention: deepRetention,
        networks: netSummary(4_500),
      });
    }
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    // Must now issue server queryLatest with the pre-entered CAN ID filter (and NOT duplicate /can/buckets)
    const framesReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-shallow-to-deep/can/frames'),
    );
    expect(framesReq.request.url).toContain('can_id_prefix=123');
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-shallow-to-deep/can/buckets'));

    framesReq.flush({
      retention: deepRetention,
      networks: ['CAN1'],
      items: [
        {
          seq: 1,
          at_ns: 10_000_000,
          at_ms: 10,
          network: 'CAN1',
          id: 0x123,
          id_hex: '0x123',
          extended: false,
          rtr: false,
          fd: false,
          dlc: 2,
          data: 'AABB',
          j1939: null,
        },
      ],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 10,
      skipped_chunks: 0,
      total_chunks_in_range: 10,
      requested_evicted: false,
    });
    await settle();
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    expect(rows().map((r) => r.getAttribute('data-seq'))).toEqual(['1']);
    expect(byId('can-paused-banner')).not.toBeNull();
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-shallow-to-deep/can/frames'));
  });

  it('does not cancel jumpToTime when bucket click transitions shallow filtered live run into scrollback', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-shallow-bucket', true);
    sendFrames(
      [
        [1, 10, 0, 0x123, 0, 2, 'AABB'],
        [2, 80, 0, 0x123, 0, 2, 'CCDD'],
      ],
      'run-shallow-bucket',
    );
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    const retention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: false,
      max_bytes: 1_048_576,
      retained_bytes: 256,
      chunk_count: 1,
      total_frames: 2,
      retained_frames: 2,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 2,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 80_000_000,
      oldest_ms: 10,
      latest_ms: 80,
    };
    const bucketsPayload = {
      retention,
      from_ns: 0,
      to_ns: 100_000_000,
      from_ms: 0,
      to_ms: 100,
      buckets: [
        {
          from_ns: 0,
          to_ns: 50_000_000,
          from_ms: 0,
          to_ms: 50,
          count: 1,
          first_seq: 1,
          last_seq: 1,
        },
        {
          from_ns: 50_000_000,
          to_ns: 100_000_000,
          from_ms: 50,
          to_ms: 100,
          count: 1,
          first_seq: 2,
          last_seq: 2,
        },
      ],
      approximate: false,
      complete: true,
      cursor_seq: null,
    };
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-shallow-bucket/can/'))) {
      if (req.request.url.includes('/can/summary')) {
        req.flush({ format: 1, retention, networks: [] });
      } else if (req.request.url.includes('/can/buckets')) {
        req.flush(bucketsPayload);
      }
    }
    await settle();

    // Enter CAN ID filter while shallow
    const idInput = byId<HTMLInputElement>('filter-can-id')!;
    idInput.value = '123';
    idInput.dispatchEvent(new Event('input'));
    await settle();
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-shallow-bucket/can/buckets'))
      .flush(bucketsPayload);
    await settle();

    // Click density bar -> triggers jumpToTime (entering scrollback while shallow)
    const bars = [
      ...el().querySelectorAll<HTMLButtonElement>('[data-testid="can-density-bar"] button'),
    ];
    expect(bars.length).toBe(2);
    bars[0].click();
    await settle();

    const jumpReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-shallow-bucket/can/frames'),
    );
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    // enteredDeep must NOT treat scrollback entry from jumpToBucketMs as shallow->deep filter trigger
    expect(jumpReq.cancelled).toBe(false);
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-shallow-bucket/can/frames'));
    jumpReq.flush({
      retention,
      networks: ['CAN1'],
      items: [],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
    });
    await settle();
  });

  it('re-queries active filter on direct deep live Run A -> deep live Run B switch without leaking Run A timer', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-deep-a', true);
    sendFrames([[1, 10, 0, 0x123, 0, 2, '1122']], 'run-deep-a');
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    const deepRetention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: false,
      max_bytes: 1_048_576,
      retained_bytes: 40_000,
      chunk_count: 10,
      total_frames: 5_000,
      retained_frames: 5_000,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 5_000,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 500_000_000,
      oldest_ms: 1,
      latest_ms: 500,
    };
    const netSummary = [
      {
        name: 'CAN1',
        total_frames: 5_000,
        dropped_frames: 0,
        untimed_dropped: 0,
        dropped_from_ns: null,
        dropped_before_ns: null,
        dropped_from_ms: null,
        dropped_before_ms: null,
      },
    ];
    const bucketsResp = {
      retention: deepRetention,
      from_ns: 1_000_000,
      to_ns: 500_000_000,
      from_ms: 1,
      to_ms: 500,
      buckets: [],
      approximate: false,
      complete: true,
      cursor_seq: null,
    };
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-deep-a/can/'))) {
      if (req.request.url.includes('/can/summary')) {
        req.flush({ format: 1, retention: deepRetention, networks: netSummary });
      } else if (req.request.url.includes('/can/buckets')) {
        req.flush(bucketsResp);
      }
    }
    await settle();

    // Edit CAN ID filter on deep run-deep-a -> schedules 150 ms debounced serverFilterTimer
    const idInput = byId<HTMLInputElement>('filter-can-id')!;
    idInput.value = '123';
    idInput.dispatchEvent(new Event('input'));
    await settle();

    // Before 150 ms expires, switch directly to deep live run-deep-b
    await vi.advanceTimersByTimeAsync(20);
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().send({
      type: 'session',
      stream_seq: 3,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      session: makeSession('run-deep-b', true),
    });
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-deep-b',
      networks: ['CAN1'],
      frames: [[5_000, 500, 0, 0x456, 0, 2, '3344']],
      dropped: { total: 1_000, queue: 0, stream: 0, untimed: 0, buffer: 1_000, by_network: {} },
      client_dropped: 0,
      kept_frames: 4_000,
      oldest_seq: 1_001,
      latest_seq: 5_000,
      has_more: false,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    // Flush run-deep-b overview summary & single filtered buckets request
    httpMock
      .expectOne('api/runs/run-deep-b/can/summary')
      .flush({ format: 1, retention: deepRetention, networks: netSummary });
    const runBBuckets = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-deep-b/can/buckets'),
    );
    expect(runBBuckets.request.url).toContain('can_id_prefix=123');
    runBBuckets.flush(bucketsResp);
    await settle();
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    // run-deep-a must receive ZERO leaked /can/frames; run-deep-b must query active filter once (and not duplicate buckets)
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-deep-a/can/frames'));
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-deep-b/can/buckets'));
    const runBFrames = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-deep-b/can/frames'),
    );
    expect(runBFrames.request.url).toContain('can_id_prefix=123');
    runBFrames.flush({
      retention: deepRetention,
      networks: ['CAN1'],
      items: [],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 10,
      skipped_chunks: 0,
      total_chunks_in_range: 10,
      requested_evicted: false,
    });
    await settle();
  });

  it('cancels pending filter timer on direct server-replay Run A -> Run B switch without leaking Run A query', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    const mkRetention = (total: number) => ({
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 4_096,
      chunk_count: 1,
      total_frames: total,
      retained_frames: total,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: total,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 100_000_000,
      oldest_ms: 10,
      latest_ms: 100,
    });
    const mkTimeline = (retention: ReturnType<typeof mkRetention>) =>
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'rep.yaml',
        recorded_to_ms: 100,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: { format: 1, ...retention },
        can_frames: [],
        faults: [],
      });
    const flushServerReplayInit = async (runId: string, expectedPrefix?: string) => {
      const retention = mkRetention(10);
      httpMock.expectOne(`api/timeline/${runId}`).flush(mkTimeline(retention));
      await settle();
      httpMock.expectOne(`api/runs/${runId}/can/summary`).flush({
        format: 1,
        retention,
        networks: [],
      });
      await settle();
      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/`))) {
        if (req.request.url.includes('/can/buckets')) {
          if (expectedPrefix) expect(req.request.url).toContain(`can_id_prefix=${expectedPrefix}`);
          req.flush({
            retention,
            from_ns: 10_000_000,
            to_ns: 100_000_000,
            from_ms: 10,
            to_ms: 100,
            buckets: [],
            approximate: false,
            complete: true,
            cursor_seq: null,
          });
        } else if (req.request.url.includes('/can/frames')) {
          if (expectedPrefix) expect(req.request.url).toContain(`can_id_prefix=${expectedPrefix}`);
          req.flush({
            retention,
            networks: ['CAN1'],
            items: [],
            has_more: false,
            scan_limited: false,
            cursor_seq: null,
            scanned_chunks: 1,
            skipped_chunks: 0,
            total_chunks_in_range: 1,
            requested_evicted: false,
          });
        }
      }
      await settle();
    };

    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/rep-a' }));
    await settle();
    await flushServerReplayInit('rep-a');

    // Edit filter on rep-a -> schedules 150 ms debounced serverFilterTimer
    const idInput = byId<HTMLInputElement>('filter-can-id')!;
    idInput.value = '123';
    idInput.dispatchEvent(new Event('input'));
    await settle();

    // Switch directly to rep-b before 150 ms expires
    await vi.advanceTimersByTimeAsync(20);
    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/rep-b' }));
    await settle();
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    // rep-a must receive NO leaked /can/frames or /can/buckets; rep-b loads with active filter 0x123
    httpMock.expectNone((r) => r.url.startsWith('api/runs/rep-a/can/'));
    await flushServerReplayInit('rep-b', '123');
    await vi.advanceTimersByTimeAsync(250);
    await settle();
    httpMock.expectNone((r) => r.url.startsWith('api/runs/rep-a/can/'));
    httpMock.expectNone((r) => r.url.startsWith('api/runs/rep-b/can/frames'));
  });

  it('avoids double-firing queries on simultaneous ?mode=&at= navigation in server replay (Raw <-> J1939)', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 4_096,
      chunk_count: 1,
      total_frames: 4,
      retained_frames: 4,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4,
      oldest_at_ns: 100_000_000,
      latest_at_ns: 600_000_000,
      oldest_ms: 100,
      latest_ms: 600,
    };
    const bucketsPayload = {
      retention,
      from_ns: 100_000_000,
      to_ns: 600_000_000,
      from_ms: 100,
      to_ms: 600,
      buckets: [],
      approximate: false,
      complete: true,
      cursor_seq: null,
    };
    const rawFrame = {
      seq: 1,
      at_ns: 100_000_000,
      at_ms: 100,
      network: 'CAN1',
      id: 0x123,
      id_hex: '0x123',
      extended: false,
      rtr: false,
      fd: false,
      dlc: 2,
      data: 'AABB',
      j1939: null,
    };
    const j1939Msg = {
      seq: 2,
      at_ns: 500_000_000,
      at_ms: 500,
      started_at_ns: 500_000_000,
      started_at_ms: 500,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN1',
      pgn: 0xf004,
      pgn_hex: '0xF004',
      sa: 0x00,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none' as const,
      priority: 3,
      pdu1: false,
      transport: 'single' as const,
      status: 'complete' as const,
      abort_reason: 0,
      length: 8,
      expected_length: 8,
      data: '1122334455667788',
      first_seq: 2,
      last_seq: 2,
      frame_count: 1,
      packets_expected: 0,
      packets_received: 0,
      retransmit_count: 0,
      conflicting_packets: 0,
    };

    // Initial load: Raw mode at ?at=100
    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/run-url-mode', at: '100' }));
    await settle();
    httpMock.expectOne('api/timeline/run-url-mode').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'url-mode.yaml',
        recorded_to_ms: 600,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: { format: 1, ...retention },
        can_frames: [],
        faults: [],
      }),
    );
    await settle();
    httpMock.expectOne('api/runs/run-url-mode/can/summary').flush({
      format: 1,
      retention,
      networks: [],
    });
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-url-mode/can/'))) {
      if (req.request.url.includes('/can/buckets')) {
        req.flush(bucketsPayload);
      } else if (req.request.url.includes('/can/frames')) {
        req.flush({
          retention,
          networks: ['CAN1'],
          items: [rawFrame],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
        });
      }
    }
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-url-mode/can/frames'))) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      });
    }
    await settle();

    // Simultaneous ?mode=j1939&at=500 on same timeline -> must issue ONE J1939 jump (not cancelled/doubled!)
    queryParams$.next(
      convertToParamMap({ timeline: '/api/timeline/run-url-mode', mode: 'j1939', at: '500' }),
    );
    await settle();
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    const j1939Req = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-url-mode/can/j1939/messages'),
    );
    expect(j1939Req.cancelled).toBe(false);
    expect(j1939Req.request.url).toContain('from_ms=500');
    const j1939BucketsReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-url-mode/can/buckets'),
    );
    expect(j1939BucketsReq.request.url).toContain('extended=true');
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-url-mode/can/frames'));

    j1939BucketsReq.flush(bucketsPayload);
    j1939Req.flush({
      retention,
      networks: ['CAN1'],
      items: [j1939Msg],
      has_more: false,
      scan_limited: false,
      cursor_at_ns: null,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
      skipped_non_j1939_frames: 1,
    });
    await settle();
    // Flush backward contextBefore hop, then flush auto-selected J1939 message detail
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-url-mode/can/j1939/messages?'))
      .flush({
        retention,
        networks: ['CAN1'],
        items: [],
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
    await settle();
    httpMock.expectOne('api/runs/run-url-mode/can/j1939/messages/2').flush({
      retention,
      message: j1939Msg,
      frames: [],
      evicted: false,
      partial_frames_evicted: false,
    });
    await settle();

    // Simultaneous ?mode=raw&at=200 on same timeline -> must issue ONE Raw jump (not cancelled/doubled!)
    queryParams$.next(
      convertToParamMap({ timeline: '/api/timeline/run-url-mode', mode: 'raw', at: '200' }),
    );
    await settle();
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    const rawJumpReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-url-mode/can/frames'),
    );
    expect(rawJumpReq.cancelled).toBe(false);
    expect(rawJumpReq.request.url).toContain('from_ms=200');
    const rawBucketsReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-url-mode/can/buckets'),
    );
    expect(rawBucketsReq.request.url).not.toContain('extended=true');
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-url-mode/can/j1939/messages'));

    rawBucketsReq.flush(bucketsPayload);
    rawJumpReq.flush({
      retention,
      networks: ['CAN1'],
      items: [rawFrame],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
    });
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-url-mode/can/frames'))) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      });
    }
    await settle();
  });

  it('re-applies ?at= focus when switching Raw <-> J1939 during inline timeline replay', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));

    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/run-inline-mode', at: '5000' }));
    await settle();
    httpMock.expectOne('api/timeline/run-inline-mode').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'inline-mode.yaml',
        recorded_to_ms: 6000,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_frames: [
          {
            at_ms: 5000,
            network: 'CAN1',
            id: 0x123,
            extended: false,
            dlc: 2,
            data: 'AABB',
          },
          {
            at_ms: 5010,
            network: 'CAN1',
            id: 0x0cf00400,
            extended: true,
            dlc: 8,
            data: '1122334455667788',
          },
        ],
      }),
    );
    await settle();

    // Raw mode initially selects the nearest STD frame (at 5000 ms, 0x123)
    expect(byId('can-trace-table')?.getAttribute('data-mode')).toBe('raw');
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('5000.000');
    expect(byId('can-inspector')?.textContent).toContain('0x123');

    // Switch Raw -> J1939 during inline replay -> focus MUST re-apply to the nearest EXT frame (5010 ms)
    byId('mode-j1939')!.click();
    await settle();
    expect(byId('can-trace-table')?.getAttribute('data-mode')).toBe('j1939');
    expect(byId('inspector-time')?.textContent?.trim()).toBe('5010.000');
    expect(byId('can-inspector')?.textContent).toContain('0x0CF00400');

    // Switch J1939 -> Raw -> focus MUST re-apply back to the nearest STD frame (5000 ms)
    byId('mode-raw')!.click();
    await settle();
    expect(byId('can-trace-table')?.getAttribute('data-mode')).toBe('raw');
    expect(byId('inspector-time')?.textContent?.trim()).toBe('5000.000');
    expect(byId('can-inspector')?.textContent).toContain('0x123');
  });

  it('clears stale STD Inspector selection when switching Raw -> J1939 with zero J1939 frames in inline and server replay', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));

    // Part 1: inline timeline with only 11-bit STD frames (0 EXT frames)
    queryParams$.next(
      convertToParamMap({ timeline: '/api/timeline/run-inline-std-only', at: '5000' }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-inline-std-only').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'inline-std-only.yaml',
        recorded_to_ms: 6000,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_frames: [
          {
            at_ms: 5000,
            network: 'CAN1',
            id: 0x123,
            extended: false,
            dlc: 2,
            data: 'AABB',
          },
        ],
      }),
    );
    await settle();

    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('can-inspector')?.textContent).toContain('0x123');

    // Switch Raw -> J1939 with 0 EXT frames -> stale STD frame MUST be cleared from Inspector
    byId('mode-j1939')!.click();
    await settle();
    expect(rows().length).toBe(0);
    expect(byId('can-inspector')).toBeNull();

    // Switch J1939 -> Raw -> auto-focus cleanly restores STD 0x123 because user did not retire focus
    byId('mode-raw')!.click();
    await settle();
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('can-inspector')?.textContent).toContain('0x123');

    // Part 2: server replay where /can/j1939/messages returns items: []
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 1_024,
      chunk_count: 1,
      total_frames: 1,
      retained_frames: 1,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 1,
      oldest_at_ns: 5_000_000_000,
      latest_at_ns: 5_000_000_000,
      oldest_ms: 5000,
      latest_ms: 5000,
    };
    const bucketsPayload = {
      retention,
      from_ns: 5_000_000_000,
      to_ns: 5_000_000_000,
      from_ms: 5000,
      to_ms: 5000,
      buckets: [],
      approximate: false,
      complete: true,
      cursor_seq: null,
    };
    queryParams$.next(
      convertToParamMap({ timeline: '/api/timeline/run-server-std-only', at: '5000' }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-server-std-only').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'server-std-only.yaml',
        recorded_to_ms: 6000,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: { format: 1, ...retention },
        can_frames: [],
        faults: [],
      }),
    );
    await settle();
    httpMock.expectOne('api/runs/run-server-std-only/can/summary').flush({
      format: 1,
      retention,
      networks: [],
    });
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-server-std-only/can/'),
    )) {
      if (req.request.url.includes('/can/buckets')) {
        req.flush(bucketsPayload);
      } else if (req.request.url.includes('/can/frames')) {
        req.flush({
          retention,
          networks: ['CAN1'],
          items: [
            {
              seq: 1,
              at_ns: 5_000_000_000,
              at_ms: 5000,
              network: 'CAN1',
              id: 0x123,
              id_hex: '0x123',
              extended: false,
              rtr: false,
              fd: false,
              dlc: 2,
              data: 'AABB',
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
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-server-std-only/can/frames'),
    )) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      });
    }
    await settle();
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('can-inspector')?.textContent).toContain('0x123');

    byId('mode-j1939')!.click();
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-server-std-only/can/'),
    )) {
      if (req.request.url.includes('/can/buckets')) {
        req.flush(bucketsPayload);
      } else if (req.request.url.includes('/can/j1939/messages')) {
        req.flush({
          retention,
          networks: ['CAN1'],
          items: [],
          has_more: false,
          scan_limited: false,
          cursor_at_ns: null,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 1,
          requested_evicted: false,
          skipped_non_j1939_frames: 1,
        });
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-server-std-only/can/j1939/messages'),
    )) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
        skipped_non_j1939_frames: 1,
      });
    }
    await settle();
    expect(byId('can-inspector')).toBeNull();
  });

  it('retires ?at= auto-focus after manual selection or inspector close so Raw <-> J1939 never hijacks or re-opens Inspector', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));

    queryParams$.next(
      convertToParamMap({ timeline: '/api/timeline/run-inline-retire', at: '5000' }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-inline-retire').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'inline-retire.yaml',
        recorded_to_ms: 6000,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_frames: [
          {
            at_ms: 5000,
            network: 'CAN1',
            id: 0x123,
            extended: false,
            dlc: 2,
            data: 'AABB',
          },
          {
            at_ms: 5010,
            network: 'CAN1',
            id: 0x0cf00400,
            extended: true,
            dlc: 8,
            data: '1122334455667788',
          },
          {
            at_ms: 5500,
            network: 'CAN1',
            id: 0x18fef100,
            extended: true,
            dlc: 8,
            data: '8877665544332211',
          },
        ],
      }),
    );
    await settle();

    expect(byId('inspector-time')?.textContent?.trim()).toBe('5000.000');

    // Repro A: user manually clicks EXT row @ 5500 ms -> Raw <-> J1939 MUST NOT hijack back to 5010 ms
    rows()[2].click();
    await settle();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('5500.000');
    expect(byId('can-inspector')?.textContent).toContain('0x18FEF100');

    byId('mode-j1939')!.click();
    await settle();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('5500.000');
    expect(byId('can-inspector')?.textContent).toContain('0x18FEF100');

    byId('mode-raw')!.click();
    await settle();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('5500.000');
    expect(byId('can-inspector')?.textContent).toContain('0x18FEF100');

    // Repro B: user closes Inspector -> Raw <-> J1939 MUST NOT re-open it
    byId('inspector-close')!.click();
    await settle();
    expect(byId('can-inspector')).toBeNull();

    byId('mode-j1939')!.click();
    await settle();
    expect(byId('can-inspector')).toBeNull();

    byId('mode-raw')!.click();
    await settle();
    expect(byId('can-inspector')).toBeNull();

    // Repro C: explicit new ?at= navigation resets retirement and re-focuses 5000 ms
    queryParams$.next(
      convertToParamMap({ timeline: '/api/timeline/run-inline-retire', at: '5000' }),
    );
    await settle();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('5000.000');
    expect(byId('can-inspector')?.textContent).toContain('0x123');

    // Repro D: manual STD selection -> Raw -> J1939 clears incompatible STD without hijacking to 5010 ms
    rows()[0].click();
    await settle();
    byId('mode-j1939')!.click();
    await settle();
    expect(byId('can-inspector')).toBeNull();
  });

  it('defers deep-history Raw queryLatest while viewing Latest tab so live follow and /can/latest stay active, then queries on Latest -> Trace', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-latest-deep', true);
    sendFrames(
      [
        [1, 10, 0, 0x123, 0, 2, 'AABB'],
        [2, 20, 0, 0x456, 0, 2, 'CCDD'],
      ],
      'run-latest-deep',
    );
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    const shallowRetention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: false,
      max_bytes: 1_048_576,
      retained_bytes: 256,
      chunk_count: 1,
      total_frames: 2,
      retained_frames: 2,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 2,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 20_000_000,
      oldest_ms: 10,
      latest_ms: 20,
    };
    const deepRetention = {
      ...shallowRetention,
      chunk_count: 10,
      total_frames: 4_500,
      retained_frames: 4_500,
      latest_seq: 4_500,
      latest_at_ns: 450_000_000,
      latest_ms: 450,
    };
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-latest-deep/can/'))) {
      if (req.request.url.includes('/can/summary')) {
        req.flush({ format: 1, retention: shallowRetention, networks: [] });
      } else if (req.request.url.includes('/can/buckets')) {
        req.flush({
          retention: shallowRetention,
          from_ns: 10_000_000,
          to_ns: 20_000_000,
          from_ms: 10,
          to_ms: 20,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();

    // Pre-enter Raw CAN ID filter while shallow
    const idInput = byId<HTMLInputElement>('filter-can-id')!;
    idInput.value = '123';
    idInput.dispatchEvent(new Event('input'));
    await settle();
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-latest-deep/can/buckets'))
      .flush({
        retention: shallowRetention,
        from_ns: 10_000_000,
        to_ns: 20_000_000,
        from_ms: 10,
        to_ms: 20,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    await settle();

    // Switch to Latest tab before crossing 4,000 frames
    byId('view-latest')!.click();
    await settle();
    httpMock.expectOne('api/runs/run-latest-deep/can/latest').flush({
      retention: shallowRetention,
      overflow: 0,
      entries: [],
    });
    await settle();

    // Passively cross 4,000 frames while on Latest tab
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-latest-deep',
      networks: ['CAN1'],
      frames: [[4_500, 450, 0, 0x456, 0, 2, 'EEFF']],
      dropped: { total: 500, queue: 0, stream: 0, untimed: 0, buffer: 500, by_network: {} },
      client_dropped: 0,
      kept_frames: 4_000,
      oldest_seq: 501,
      latest_seq: 4_500,
      has_more: false,
    });
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    // Must NOT pause live follow or fire hidden /can/frames while viewing Latest; /can/latest keeps refreshing
    expect(byId('can-paused-banner')).toBeNull();
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-latest-deep/can/frames'));
    httpMock.expectOne('api/runs/run-latest-deep/can/latest').flush({
      retention: deepRetention,
      overflow: 0,
      entries: [],
    });
    await settle();

    // Switch Latest -> Trace -> now enteredDeep fires server queryLatest with the pre-entered filter
    byId('view-trace')!.click();
    await settle();
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-latest-deep/can/summary'),
    )) {
      req.flush({ format: 1, retention: deepRetention, networks: [] });
    }
    const traceFramesReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-latest-deep/can/frames'),
    );
    expect(traceFramesReq.request.url).toContain('can_id_prefix=123');
    traceFramesReq.flush({
      retention: deepRetention,
      networks: ['CAN1'],
      items: [
        {
          seq: 1,
          at_ns: 10_000_000,
          at_ms: 10,
          network: 'CAN1',
          id: 0x123,
          id_hex: '0x123',
          extended: false,
          rtr: false,
          fd: false,
          dlc: 2,
          data: 'AABB',
          j1939: null,
        },
      ],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 10,
      skipped_chunks: 0,
      total_chunks_in_range: 10,
      requested_evicted: false,
    });
    await settle();
    expect(rows().map((r) => r.getAttribute('data-seq'))).toEqual(['1']);
    expect(byId('can-paused-banner')).not.toBeNull();
  });

  it('switches Trace -> Latest in J1939 server replay with active PGN filter without firing Raw queryLatest or buckets', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 4_096,
      chunk_count: 1,
      total_frames: 10,
      retained_frames: 10,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 10,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 100_000_000,
      oldest_ms: 10,
      latest_ms: 100,
    };

    queryParams$.next(
      convertToParamMap({ timeline: '/api/timeline/rep-j1939-tab', mode: 'j1939' }),
    );
    await settle();
    httpMock.expectOne('api/timeline/rep-j1939-tab').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'rep-j1939-tab.yaml',
        recorded_to_ms: 100,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: { format: 1, ...retention },
        can_frames: [],
        faults: [],
      }),
    );
    await settle();
    httpMock.expectOne('api/runs/rep-j1939-tab/can/summary').flush({
      format: 1,
      retention,
      networks: [],
    });
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/rep-j1939-tab/can/'))) {
      if (req.request.url.includes('/can/buckets')) {
        req.flush({
          retention,
          from_ns: 10_000_000,
          to_ns: 100_000_000,
          from_ms: 10,
          to_ms: 100,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      } else if (req.request.url.includes('/can/j1939/messages')) {
        req.flush({
          retention,
          networks: ['CAN1'],
          items: [],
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
      }
    }
    await settle();

    // Enter active J1939 PGN filter before switching Trace -> Latest
    const pgnInput = byId<HTMLInputElement>('filter-j1939-pgn')!;
    pgnInput.value = 'F004';
    pgnInput.dispatchEvent(new Event('input'));
    await settle();
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/rep-j1939-tab/can/j1939/messages') &&
          r.url.includes('pgn_prefix=F004'),
      )
      .flush({
        retention,
        networks: ['CAN1'],
        items: [],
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
    await settle();

    // Switch Trace -> Latest in server replay: must fetch /can/latest only (no Raw /can/frames or /can/buckets!)
    byId('view-latest')!.click();
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    httpMock.expectOne('api/runs/rep-j1939-tab/can/latest').flush({
      retention,
      overflow: 0,
      entries: [],
    });
    await settle();
    httpMock.expectNone((r) => r.url.startsWith('api/runs/rep-j1939-tab/can/frames'));
    httpMock.expectNone((r) => r.url.startsWith('api/runs/rep-j1939-tab/can/buckets'));
  });
});
