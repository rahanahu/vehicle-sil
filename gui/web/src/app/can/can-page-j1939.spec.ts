import { HttpTestingController } from '@angular/common/http/testing';
import { convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { LIVE_UPDATE_THROTTLE_MS } from './can-page';
import { createCanPageHarness } from './can-page-test-harness';

describe('CanPage J1939 reconstructed 1-message=1-row Trace, detail inspector, jump-to-Raw & degraded modes', () => {
  const harness = createCanPageHarness();
  const { byId, allById, settle } = harness;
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

  it('renders 20-byte BAM, RTS/CTS distinct ACK time, incomplete status badge, constituent frames, and jump-to-Raw', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 4096,
      chunk_count: 2,
      total_frames: 10,
      retained_frames: 10,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 10,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 30_000_000,
      oldest_ms: 1,
      latest_ms: 30,
    };

    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-j1939-ui', mode: 'j1939' }));
    await settle();

    httpMock.expectOne('api/timeline/run-j1939-ui').flush({
      vehicle_sil_timeline: 2,
      run_id: 'run-j1939-ui',
      scenario: { name: 'J1939 UI', status: 'passed' },
      recorded_to_ms: 30,
      can_networks: ['CAN1', 'CAN2'],
      can_frames: [],
      can_log: { format: 1, ...retention },
    });
    await settle();

    httpMock.expectOne('api/runs/run-j1939-ui/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'CAN1',
          total_frames: 8,
          dropped_frames: 0,
          untimed_dropped: 0,
          dropped_from_ns: null,
          dropped_before_ns: null,
          dropped_from_ms: null,
          dropped_before_ms: null,
        },
        {
          name: 'CAN2',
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
    await settle();

    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-j1939-ui/can/buckets'))
      .flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 30_000_000,
        from_ms: 1,
        to_ms: 30,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });

    const bamMsg = {
      seq: 1,
      first_seq: 1,
      last_seq: 8,
      at_ns: 8_000_000,
      at_ms: 8,
      started_at_ns: 1_000_000,
      started_at_ms: 1,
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
    };
    const rtsMsg = {
      seq: 20,
      first_seq: 20,
      last_seq: 25,
      at_ns: 22_000_000,
      at_ms: 22,
      started_at_ns: 20_000_000,
      started_at_ms: 20,
      ack_at_ns: 30_000_000,
      ack_at_ms: 30,
      network: 'CAN1',
      transport: 'rts_cts',
      status: 'complete',
      abort_reason: 0,
      priority: 7,
      pgn: 0xfece,
      pgn_hex: '0xFECE',
      pdu1: false,
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific',
      length: 14,
      expected_length: 14,
      packets_expected: 2,
      packets_received: 2,
      frame_count: 6,
      retransmit_count: 1,
      conflicting_packets: 0,
      data: '0102030405060708090A0B0C0D0E',
    };
    const abortedMsg = {
      seq: 30,
      first_seq: 30,
      last_seq: 31,
      at_ns: 31_000_000,
      at_ms: 31,
      started_at_ns: 30_000_000,
      started_at_ms: 30,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN2',
      transport: 'rts_cts',
      status: 'aborted_by_receiver',
      abort_reason: 2,
      priority: 7,
      pgn: 0xfeeb,
      pgn_hex: '0xFEEB',
      pdu1: false,
      sa: 0x21,
      sa_hex: '0x21',
      da: 0x10,
      da_hex: '0x10',
      da_kind: 'specific',
      length: 0,
      expected_length: 20,
      packets_expected: 3,
      packets_received: 1,
      frame_count: 2,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '',
    };

    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-j1939-ui/can/j1939/messages'))
      .flush({
        retention,
        networks: ['CAN1', 'CAN2'],
        items: [bamMsg, rtsMsg, abortedMsg],
        has_more: false,
        scan_limited: false,
        cursor_at_ns: null,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
        skipped_non_j1939_frames: 2,
      });
    await settle();

    expect(byId('can-j1939-degraded')).toBeNull();
    expect(byId('can-j1939-excluded')?.textContent).toContain('2 件');
    const rowEls = allById('can-row');
    expect(rowEls).toHaveLength(3);
    expect(rowEls[0].getAttribute('data-transport')).toBe('bam');
    expect(rowEls[0].textContent).toContain('0xFF (BAM)');
    expect(rowEls[0].textContent).toContain('20 B');
    expect(rowEls[0].textContent).toContain('10 11 12');

    // Non-complete row shows distinct status badge and 0 / 20 B (never fake payload)
    expect(rowEls[2].getAttribute('data-status')).toBe('aborted_by_receiver');
    expect(rowEls[2].querySelector('[data-testid="j1939-status-badge"]')?.textContent).toContain(
      '受信側中断',
    );
    expect(rowEls[2].querySelector('[data-testid="j1939-length"]')?.textContent?.trim()).toBe(
      '0 / 20 B',
    );

    // Click RTS/CTS row -> fetches detail, shows distinct Message time (22.000) vs ACK time (30.000), responder CTS/EOMA
    rowEls[1].click();
    await settle();
    httpMock.expectOne('api/runs/run-j1939-ui/can/j1939/messages/20').flush({
      retention,
      networks: ['CAN1', 'CAN2'],
      found: true,
      evicted: false,
      partial_frames_evicted: false,
      message: rtsMsg,
      frames: [
        {
          frame: {
            seq: 20,
            at_ns: 20_000_000,
            at_ms: 20,
            network: 'CAN1',
            id: 0x1cec2110,
            id_hex: '0x1CEC2110',
            extended: true,
            dlc: 8,
            data: '100E0002FFCEFE00',
            rtr: false,
            fd: false,
            j1939: null,
          },
          role: 'rts',
          tp_seq: null,
          retransmit: false,
          conflicting: false,
          bad_packet: false,
          from_responder: false,
          direction: 'initiator',
        },
        {
          frame: {
            seq: 21,
            at_ns: 21_000_000,
            at_ms: 21,
            network: 'CAN1',
            id: 0x1cec1021,
            id_hex: '0x1CEC1021',
            extended: true,
            dlc: 8,
            data: '110201FFFFCEFE00',
            rtr: false,
            fd: false,
            j1939: null,
          },
          role: 'cts',
          tp_seq: null,
          retransmit: false,
          conflicting: false,
          bad_packet: false,
          from_responder: true,
          direction: 'responder',
        },
        {
          frame: {
            seq: 25,
            at_ns: 30_000_000,
            at_ms: 30,
            network: 'CAN1',
            id: 0x1cec1021,
            id_hex: '0x1CEC1021',
            extended: true,
            dlc: 8,
            data: '130E0002FFCEFE00',
            rtr: false,
            fd: false,
            j1939: null,
          },
          role: 'eom_ack',
          tp_seq: null,
          retransmit: false,
          conflicting: false,
          bad_packet: false,
          from_responder: true,
          direction: 'responder',
        },
      ],
    });
    await settle();

    expect(byId('inspector-j1939-time')?.textContent?.trim()).toBe('22.000');
    expect(byId('inspector-j1939-started-time')?.textContent?.trim()).toBe('20.000');
    expect(byId('inspector-j1939-ack-time')?.textContent?.trim()).toBe('30.000');
    expect(byId('inspector-da')?.textContent?.replace(/\s+/g, ' ').trim()).toContain(
      '0x21（個別 / RTS/CTS）',
    );
    expect(byId('inspector-j1939-payload')?.textContent?.trim()).toBe(
      '01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E',
    );
    const frameBtns = allById('inspector-j1939-frame-row');
    expect(frameBtns).toHaveLength(3);
    expect(frameBtns[1].getAttribute('data-role')).toBe('cts');
    expect(frameBtns[1].getAttribute('data-direction')).toBe('responder');

    // Click CTS frame #21 -> switches to Raw CAN mode, jumps to exact raw seq #21 via jumpToSeq!
    frameBtns[1].click();
    await settle();
    expect(byId('mode-raw')?.getAttribute('aria-pressed')).toBe('true');
    const rawCtsItem = {
      seq: 21,
      at_ns: 21_000_000,
      at_ms: 21,
      network: 'CAN1',
      id: 0x1cec1021,
      id_hex: '0x1CEC1021',
      extended: true,
      dlc: 8,
      data: '110201FFFFCEFE00',
      rtr: false,
      fd: false,
      j1939: null,
    };
    const rawJumpReqs = httpMock.match((r) => r.url.startsWith('api/runs/run-j1939-ui/can/frames'));
    expect(rawJumpReqs.length).toBeGreaterThan(0);
    expect(rawJumpReqs[0].request.url).toContain('direction=forward');
    for (const req of rawJumpReqs) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [rawCtsItem],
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
    expect(byId('can-trace-table')?.getAttribute('data-mode')).toBe('raw');
    expect(byId('can-row')?.getAttribute('data-seq')).toBe('21');
    expect(byId('inspector-raw-id')?.textContent).toContain('0x1CEC1021');
  });

  it('shows degraded-mode banner for 400 unsupported backend, immediately loads raw rows, and switches to Raw CAN in 1 click (BF-4)', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 1024,
      chunk_count: 1,
      total_frames: 1,
      retained_frames: 1,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 1,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 1_000_000,
      oldest_ms: 1,
      latest_ms: 1,
    };

    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-unsup', mode: 'j1939' }));
    await settle();

    httpMock.expectOne('api/timeline/run-unsup').flush({
      vehicle_sil_timeline: 2,
      run_id: 'run-unsup',
      recorded_to_ms: 1,
      can_networks: ['CAN1'],
      can_frames: [],
      can_log: { format: 1, ...retention },
    });
    await settle();

    httpMock.expectOne('api/runs/run-unsup/can/summary').flush({
      format: 1,
      retention,
      networks: [],
    });
    await settle();

    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-unsup/can/buckets'))
      .flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 1_000_000,
        from_ms: 1,
        to_ms: 1,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });

    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-unsup/can/j1939/messages'))
      .flush(
        {
          error: {
            code: 'unsupported',
            message: 'J1939 reconstruction unsupported',
            detail: { reason: 'unsupported-backend' },
          },
        },
        { status: 400, statusText: 'Bad Request' },
      );
    await settle();

    // BF-4 / #24 Blocking #1: falling back from 400 unsupported immediately fetches raw frames so degraded J1939 shows single-frame 29-bit rows!
    const fallbackFrameReqs = httpMock.match((r) =>
      r.url.startsWith('api/runs/run-unsup/can/frames'),
    );
    expect(fallbackFrameReqs.length).toBeGreaterThan(0);
    for (const req of fallbackFrameReqs) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [
          {
            seq: 1,
            at_ns: 1_000_000,
            at_ms: 1,
            network: 'CAN1',
            id: 0x0cf00400,
            id_hex: '0x0CF00400',
            extended: true,
            dlc: 8,
            data: '1122334455667788',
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
    }
    await settle();

    const banner = byId('can-j1939-degraded');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('data-degraded-reason')).toBe('unsupported-backend');
    expect(allById('can-row')).toHaveLength(1);
    byId('can-j1939-degraded-raw-btn')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-unsup/can/'))) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 1_000_000,
        from_ms: 1,
        to_ms: 1,
        approximate: false,
        complete: true,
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
    expect(byId('mode-raw')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('can-j1939-degraded')).toBeNull();
  });

  it('preserves ?at= focus on server replay J1939 -> Raw CAN switch and never lets ?at= hijack constituent-frame jump (BF-3 & BF-4)', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 4096,
      chunk_count: 1,
      total_frames: 520,
      retained_frames: 520,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 520,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 50_000_000,
      oldest_ms: 1,
      latest_ms: 50,
    };
    const rtsMsg = {
      seq: 490,
      first_seq: 490,
      last_seq: 495,
      at_ns: 10_000_000,
      at_ms: 10,
      started_at_ns: 10_000_000,
      started_at_ms: 10,
      ack_at_ns: 15_000_000,
      ack_at_ms: 15,
      network: 'CAN1',
      pgn: 0xfece,
      pgn_hex: '0x0FECE',
      priority: 6,
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific' as const,
      pdu1: false,
      transport: 'rts_cts' as const,
      status: 'complete' as const,
      expected_length: 14,
      length: 14,
      data: '0102030405060708090A0B0C0D0E',
      frame_count: 6,
      packets_expected: 2,
      packets_received: 2,
      retransmit_count: 0,
      conflicting_packets: 0,
      abort_reason: 0,
    };

    queryParams$.next(
      convertToParamMap({ timeline: 'api/timeline/run-bf34', at: '10', mode: 'j1939' }),
    );
    await settle();

    httpMock.expectOne('api/timeline/run-bf34').flush({
      vehicle_sil_timeline: 2,
      run_id: 'run-bf34',
      recorded_to_ms: 50,
      can_networks: ['CAN1'],
      can_frames: [],
      can_log: { format: 1, ...retention },
    });
    await settle();

    httpMock.expectOne('api/runs/run-bf34/can/summary').flush({
      format: 1,
      retention,
      networks: [],
    });
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-bf34/can/buckets'))) {
      r.flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 50_000_000,
        from_ms: 1,
        to_ms: 50,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    const j1939Init = httpMock.match((r) =>
      r.url.startsWith('api/runs/run-bf34/can/j1939/messages?'),
    );
    expect(j1939Init.length).toBeGreaterThan(0);
    for (const req of j1939Init) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: req.request.url.includes('direction=forward') ? [rtsMsg] : [],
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
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-bf34/can/j1939/messages?'),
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
        skipped_non_j1939_frames: 0,
      });
    }
    await settle();

    // Auto-focused detail for seq 490 with constituent CTS at seq 491 (also at t=10ms)
    httpMock.expectOne('api/runs/run-bf34/can/j1939/messages/490').flush({
      retention,
      networks: ['CAN1'],
      found: true,
      evicted: false,
      partial_frames_evicted: false,
      message: rtsMsg,
      frames: [
        {
          frame: {
            seq: 491,
            at_ns: 10_000_000,
            at_ms: 10,
            network: 'CAN1',
            id: 0x1cec1021,
            id_hex: '0x1CEC1021',
            extended: true,
            dlc: 8,
            data: '110201FFFFCEFE00',
            rtr: false,
            fd: false,
            j1939: null,
          },
          role: 'cts',
          tp_seq: null,
          retransmit: false,
          conflicting: false,
          bad_packet: false,
          from_responder: true,
          direction: 'responder',
        },
      ],
    });
    await settle();

    // BF-3: click constituent frame #491 -> queries after_seq=465 (491 - 1 - 25), selects #491 even when another frame #480 shares t=10ms!
    byId('inspector-j1939-frame-row')!.click();
    await settle();
    const seqJumpReqs = httpMock.match((r) => r.url.startsWith('api/runs/run-bf34/can/frames'));
    expect(seqJumpReqs).toHaveLength(1);
    expect(seqJumpReqs[0].request.url).toContain('after_seq=465');
    expect(seqJumpReqs[0].request.url).toContain('direction=forward');
    seqJumpReqs[0].flush({
      retention,
      networks: ['CAN1'],
      items: [
        {
          seq: 480,
          at_ns: 10_000_000,
          at_ms: 10,
          network: 'CAN1',
          id: 0x0cf00400,
          id_hex: '0x0CF00400',
          extended: true,
          dlc: 8,
          data: 'AAAAAAAAAAAAAAAA',
          rtr: false,
          fd: false,
          j1939: null,
        },
        {
          seq: 491,
          at_ns: 10_000_000,
          at_ms: 10,
          network: 'CAN1',
          id: 0x1cec1021,
          id_hex: '0x1CEC1021',
          extended: true,
          dlc: 8,
          data: '110201FFFFCEFE00',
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
    // F-5: jumpToRawConstituentFrame refreshes /can/buckets to unfiltered {} (no extended=true)
    const rawJumpBuckets = httpMock.expectOne(
      (r) => r.url.startsWith('api/runs/run-bf34/can/buckets') && !r.url.includes('extended=true'),
    );
    rawJumpBuckets.flush({
      retention,
      from_ns: 1_000_000,
      to_ns: 50_000_000,
      from_ms: 1,
      to_ms: 50,
      buckets: [],
      approximate: false,
      complete: true,
      cursor_seq: null,
    });
    await settle();
    // ?at=10 focusEffect must NOT hijack selectedFrame to seq=480!
    expect(byId('inspector-raw-id')?.textContent).toContain('0x1CEC1021');

    // BF-4: switch J1939 -> Raw CAN preserves ?at=10 focus via from_ms=10 (NOT tail queryLatest)!
    byId('mode-j1939')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-bf34/can/'))) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [rtsMsg],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 50_000_000,
        from_ms: 1,
        to_ms: 50,
        approximate: false,
        complete: true,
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
    await settle();

    byId('mode-raw')!.click();
    await settle();
    const rawSwitchReqs = httpMock.match((r) => r.url.startsWith('api/runs/run-bf34/can/frames'));
    expect(rawSwitchReqs.length).toBeGreaterThan(0);
    expect(rawSwitchReqs[0].request.url).toContain('from_ms=10');
    expect(rawSwitchReqs[0].request.url).toContain('direction=forward');
    for (const req of rawSwitchReqs) {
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
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-bf34/can/'))) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 50_000_000,
        from_ms: 1,
        to_ms: 50,
        approximate: false,
        complete: true,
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

  it('auto-updates open J1939 Inspector when live transfer transitions in_progress -> complete and recovers from 503 teardown (BF-1 & BF-2)', async () => {
    const ok = { ok: true, reason: null, message: null, caution: null };
    const retention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 2048,
      chunk_count: 1,
      total_frames: 2,
      retained_frames: 2,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 2,
      oldest_at_ns: 30_000_000,
      latest_at_ns: 35_000_000,
      oldest_ms: 30,
      latest_ms: 35,
    };
    const inProgressMsg = {
      seq: 1,
      first_seq: 1,
      last_seq: 2,
      at_ns: 35_000_000,
      at_ms: 35,
      started_at_ns: 30_000_000,
      started_at_ms: 30,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN1',
      pgn: 0xfece,
      pgn_hex: '0x0FECE',
      priority: 6,
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific' as const,
      pdu1: false,
      transport: 'rts_cts' as const,
      status: 'in_progress' as const,
      expected_length: 20,
      length: 0,
      data: '',
      frame_count: 2,
      packets_expected: 3,
      packets_received: 0,
      retransmit_count: 0,
      conflicting_packets: 0,
      abort_reason: 0,
    };
    const completeMsg = {
      ...inProgressMsg,
      last_seq: 6,
      at_ns: 45_000_000,
      at_ms: 45,
      ack_at_ns: 50_000_000,
      ack_at_ms: 50,
      status: 'complete' as const,
      length: 20,
      data: '0102030405060708090A0B0C0D0E0F1011121314',
      frame_count: 6,
      packets_received: 3,
    };

    const baseSession = {
      id: 'run-live-bf12',
      run_t0_ms: 0,
      file: 'simulation.yaml',
      speed: 'max',
      state: 'running',
      phase: 'running',
      stop: 'none',
      last_seq: 1,
      last_t_ms: 0,
      time: null,
      last_command: null,
      launcher_state: null,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      timeline_url: null as string | null,
      intent: { record_can: true, can_max_bytes: 67_108_864 },
      check: null,
      participants: [],
      findings: [],
      result: null,
      launcher: {
        mode: 'cold',
        pid: 1,
        running: true,
        process_alive: true,
        exit_code: null,
        signal: null,
        silent_s: null,
      },
      log: {},
      problems: [],
      problems_omitted: 0,
      scenario: null,
      can: {
        state: 'recording',
        reason: null,
        networks: ['CAN1'],
        total_frames: 2,
        kept_frames: 2,
        oldest_seq: 1,
        latest_seq: 2,
        ring_log_backed: true,
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      },
    };

    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-bf12',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: baseSession,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: 'run-live-bf12', last_seq: 1 });
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-live-bf12/can/'))) {
      r.flush({
        format: 1,
        retention,
        networks: [],
        buckets: [],
        from_ns: 30_000_000,
        to_ns: 35_000_000,
        from_ms: 30,
        to_ms: 35,
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    await settle();

    // Switch to J1939 mode and receive initial in_progress row
    byId('mode-j1939')!.click();
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-live-bf12/can/buckets'),
    )) {
      r.flush({
        retention,
        from_ns: 30_000_000,
        to_ns: 35_000_000,
        from_ms: 30,
        to_ms: 35,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-live-bf12/can/j1939/messages?'))
      .flush({
        retention,
        networks: ['CAN1'],
        items: [inProgressMsg],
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

    // Open Inspector while transfer is still in_progress
    byId('can-row')!.click();
    await settle();
    httpMock.expectOne('api/runs/run-live-bf12/can/j1939/messages/1').flush({
      retention,
      networks: ['CAN1'],
      found: true,
      evicted: false,
      partial_frames_evicted: false,
      message: inProgressMsg,
      frames: [],
    });
    await settle();
    expect(byId('inspector-j1939-time')?.textContent?.trim()).toBe('35.000');
    expect(byId('inspector-j1939-incomplete-note')).not.toBeNull();

    // BF-1: live frame arrival triggers silent refresh that hits transient 503 closing -> must NOT latch degraded mode!
    await vi.advanceTimersByTimeAsync(200);
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-live-bf12',
      networks: ['CAN1'],
      frames: [[4, 42, 0, 0x1ceb2110, 1, 8, '0208090A0B0C0D0E']],
      latest_seq: 4,
      client_dropped: 0,
      has_more: false,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    });
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-live-bf12/can/summary'),
    )) {
      r.flush({
        format: 1,
        retention: { ...retention, total_frames: 4, retained_frames: 4, latest_seq: 4 },
        networks: [],
      });
    }
    const transientReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-live-bf12/can/j1939/messages?'),
    );
    transientReq.flush(
      { error: { code: 'unavailable', message: 'closing', detail: { reason: 'closing' } } },
      { status: 503, statusText: 'Service Unavailable' },
    );
    await settle();
    expect(byId('can-j1939-degraded')).toBeNull();
    expect(allById('can-row')).toHaveLength(1);

    // BF-1 + BF-2: run ends & timeline_url arrives -> auto-refreshes from .canlog, completes row & auto-updates open Inspector + re-fetches detail!
    fake.last().send({
      type: 'session',
      stream_seq: 3,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      session: {
        ...baseSession,
        state: 'ended',
        phase: 'ended',
        timeline_url: 'api/timeline/run-live-bf12',
        launcher: { ...baseSession.launcher, running: false, process_alive: false, exit_code: 0 },
        can: { ...baseSession.can, state: 'ended', total_frames: 6, kept_frames: 6, latest_seq: 6 },
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-live-bf12/can/summary'),
    )) {
      r.flush({
        format: 1,
        retention: {
          ...retention,
          recording: false,
          closed: true,
          total_frames: 6,
          retained_frames: 6,
          latest_seq: 6,
        },
        networks: [],
      });
    }
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-live-bf12/can/buckets'),
    )) {
      r.flush({
        retention: {
          ...retention,
          recording: false,
          closed: true,
          total_frames: 6,
          retained_frames: 6,
          latest_seq: 6,
        },
        from_ns: 30_000_000,
        to_ns: 50_000_000,
        from_ms: 30,
        to_ms: 50,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    const finalListReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-live-bf12/can/j1939/messages?'),
    );
    finalListReq.flush({
      retention: {
        ...retention,
        recording: false,
        closed: true,
        total_frames: 6,
        retained_frames: 6,
        latest_seq: 6,
      },
      networks: ['CAN1'],
      items: [completeMsg],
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

    // BF-2: open Inspector immediately updated to complete (45.000 ms, ACK 50.000 ms, 20B payload) AND silently re-fetched detail!
    const detailRefresh = httpMock.expectOne('api/runs/run-live-bf12/can/j1939/messages/1');
    detailRefresh.flush({
      retention: {
        ...retention,
        recording: false,
        closed: true,
        total_frames: 6,
        retained_frames: 6,
        latest_seq: 6,
      },
      networks: ['CAN1'],
      found: true,
      evicted: false,
      partial_frames_evicted: false,
      message: completeMsg,
      frames: [
        {
          frame: {
            seq: 6,
            at_ns: 50_000_000,
            at_ms: 50,
            network: 'CAN1',
            id: 0x1cec1021,
            id_hex: '0x1CEC1021',
            extended: true,
            dlc: 8,
            data: '13140003FFCEFE00',
            rtr: false,
            fd: false,
            j1939: null,
          },
          role: 'eom_ack',
          tp_seq: null,
          retransmit: false,
          conflicting: false,
          bad_packet: false,
          from_responder: true,
          direction: 'responder',
        },
      ],
    });
    await settle();

    expect(byId('can-j1939-degraded')).toBeNull();
    expect(byId('inspector-j1939-time')?.textContent?.trim()).toBe('45.000');
    expect(byId('inspector-j1939-ack-time')?.textContent?.trim()).toBe('50.000');
    expect(byId('inspector-j1939-incomplete-note')).toBeNull();
    expect(byId('inspector-j1939-payload')?.textContent?.trim()).toContain('01 02 03 04');
    expect(allById('inspector-j1939-frame-row')).toHaveLength(1);
    expect(byId('inspector-j1939-frame-row')?.getAttribute('data-role')).toBe('eom_ack');
  });

  it('clears raw-seq scroll intent when jumpToSeq completes with 0 rows so later ?at= Raw focus recovery works', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 8192,
      chunk_count: 1,
      total_frames: 500,
      retained_frames: 500,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 500,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 50_000_000,
      oldest_ms: 1,
      latest_ms: 50,
    };
    const rtsMsg = {
      seq: 10,
      first_seq: 490,
      last_seq: 492,
      at_ns: 10_000_000,
      at_ms: 10,
      started_at_ns: 9_000_000,
      started_at_ms: 9,
      ack_at_ns: 11_000_000,
      ack_at_ms: 11,
      network: 'CAN1',
      transport: 'rts_cts',
      status: 'complete',
      abort_reason: 0,
      priority: 6,
      pgn: 0xfece,
      pgn_hex: '0xFECE',
      pdu1: false,
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific',
      length: 4,
      expected_length: 4,
      packets_expected: 1,
      packets_received: 1,
      frame_count: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '01020304',
    };

    queryParams$.next(
      convertToParamMap({ timeline: 'api/timeline/run-empty-jump', mode: 'j1939', at: '10' }),
    );
    await settle();

    httpMock.expectOne('api/timeline/run-empty-jump').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        run_id: 'run-empty-jump',
        scenario: { name: 'Empty Jump', status: 'passed' },
        recorded_to_ms: 50,
        can_networks: ['CAN1'],
        can_frames: [],
        can_log: { format: 1, ...retention },
      }),
    );
    await settle();

    httpMock.expectOne('api/runs/run-empty-jump/can/summary').flush({
      format: 1,
      retention,
      networks: [],
    });
    await settle();

    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-empty-jump/can/buckets'),
    )) {
      r.flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 50_000_000,
        from_ms: 1,
        to_ms: 50,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    const j1939Init = httpMock.match((req) =>
      req.url.startsWith('api/runs/run-empty-jump/can/j1939/messages?'),
    );
    expect(j1939Init.length).toBeGreaterThan(0);
    for (const r of j1939Init) {
      r.flush({
        retention,
        networks: ['CAN1'],
        items: r.request.url.includes('direction=forward') ? [rtsMsg] : [],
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
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-empty-jump/can/j1939/messages?'),
    )) {
      r.flush({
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
    await settle();

    httpMock.expectOne('api/runs/run-empty-jump/can/j1939/messages/10').flush({
      retention,
      networks: ['CAN1'],
      found: true,
      evicted: false,
      partial_frames_evicted: false,
      message: rtsMsg,
      frames: [
        {
          frame: {
            seq: 491,
            at_ns: 10_000_000,
            at_ms: 10,
            network: 'CAN1',
            id: 0x1cec1021,
            id_hex: '0x1CEC1021',
            extended: true,
            dlc: 8,
            data: '110201FFFFCEFE00',
            rtr: false,
            fd: false,
            j1939: null,
          },
          role: 'cts',
          tp_seq: null,
          retransmit: false,
          conflicting: false,
          bad_packet: false,
          from_responder: true,
          direction: 'responder',
        },
      ],
    });
    await settle();

    // Constituent-frame jump resolves with 0 rows (e.g., evicted frame) -> raw-seq intent must clear.
    byId('inspector-j1939-frame-row')!.click();
    await settle();
    const jumpReqs = httpMock.match((r) => r.url.startsWith('api/runs/run-empty-jump/can/frames'));
    expect(jumpReqs.length).toBeGreaterThan(0);
    for (const req of jumpReqs) {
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
        requested_evicted: true,
      });
    }
    await settle();
    // Flush any fallback backward query from jumpToSeq when forward returned 0 rows.
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-empty-jump/can/frames'),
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
        requested_evicted: true,
      });
    }
    await settle();

    // Switching back to J1939 and then Raw CAN must recover ?at=10 via from_ms=10 (not stay blocked).
    byId('mode-j1939')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-empty-jump/can/'))) {
      if (req.cancelled) continue;
      req.flush({
        retention,
        networks: ['CAN1'],
        items: [rtsMsg],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 50_000_000,
        from_ms: 1,
        to_ms: 50,
        approximate: false,
        complete: true,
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
    await settle();

    byId('mode-raw')!.click();
    await settle();
    const recoveryReqs = httpMock.match((r) =>
      r.url.startsWith('api/runs/run-empty-jump/can/frames'),
    );
    expect(recoveryReqs.length).toBeGreaterThan(0);
    expect(recoveryReqs.some((r) => r.request.url.includes('from_ms=10'))).toBe(true);
  });

  it('clears an interrupted raw-seq intent when switching back to J1939 and starting a new live run', async () => {
    const ok = { ok: true, reason: null, message: null, caution: null };
    const makeSession = (runId: string, running: boolean, totalFrames: number) => ({
      id: runId,
      run_t0_ms: 0,
      file: 'simulation.yaml',
      speed: 'max',
      state: running ? 'running' : 'ended',
      phase: running ? 'running' : 'ended',
      stop: 'none',
      last_seq: 1,
      last_t_ms: 50,
      time: null,
      last_command: null,
      launcher_state: null,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      timeline_url: null as string | null,
      intent: { record_can: true, can_max_bytes: 67_108_864 },
      check: null,
      participants: [],
      findings: [],
      result: null,
      launcher: {
        mode: 'cold',
        pid: 42,
        running,
        process_alive: running,
        exit_code: running ? null : 0,
        signal: null,
        silent_s: null,
      },
      log: {},
      problems: [],
      problems_omitted: 0,
      scenario: null,
      can: {
        state: running ? 'recording' : 'ended',
        reason: null,
        networks: ['CAN1'],
        total_frames: totalFrames,
        kept_frames: totalFrames,
        oldest_seq: 1,
        latest_seq: totalFrames,
        ring_log_backed: true,
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      },
    });
    const retention1 = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 4096,
      chunk_count: 1,
      total_frames: 50,
      retained_frames: 50,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 50,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 50_000_000,
      oldest_ms: 1,
      latest_ms: 50,
    };
    const msg1 = {
      seq: 1,
      first_seq: 42,
      last_seq: 42,
      at_ns: 42_000_000,
      at_ms: 42,
      started_at_ns: 42_000_000,
      started_at_ms: 42,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN1',
      transport: 'single',
      status: 'complete',
      abort_reason: 0,
      priority: 6,
      pgn: 0xf004,
      pgn_hex: '0xF004',
      pdu1: false,
      sa: 0x00,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none',
      length: 8,
      expected_length: 8,
      packets_expected: 0,
      packets_received: 0,
      frame_count: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '1122334455667788',
    };

    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-int',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      session: makeSession('run-int-1', false, 50),
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: 'run-int-1', last_seq: 1 });
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-int-1/can/'))) {
      r.flush({
        format: 1,
        retention: retention1,
        networks: [],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 50_000_000,
        from_ms: 1,
        to_ms: 50,
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    await settle();

    byId('mode-j1939')!.click();
    await settle();

    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-int-1/can/buckets'))) {
      r.flush({
        retention: retention1,
        from_ns: 1_000_000,
        to_ns: 50_000_000,
        from_ms: 1,
        to_ms: 50,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-int-1/can/j1939/messages?'))
      .flush({
        retention: retention1,
        networks: ['CAN1'],
        items: [msg1],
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

    byId('can-row')!.click();
    await settle();
    httpMock.expectOne('api/runs/run-int-1/can/j1939/messages/1').flush({
      retention: retention1,
      networks: ['CAN1'],
      found: true,
      evicted: false,
      partial_frames_evicted: false,
      message: msg1,
      frames: [
        {
          frame: {
            seq: 42,
            at_ns: 42_000_000,
            at_ms: 42,
            network: 'CAN1',
            id: 0x0cf00400,
            id_hex: '0x0CF00400',
            extended: true,
            dlc: 8,
            data: '1122334455667788',
            rtr: false,
            fd: false,
            j1939: null,
          },
          role: 'single',
          tp_seq: null,
          retransmit: false,
          conflicting: false,
          bad_packet: false,
          from_responder: false,
          direction: 'initiator',
        },
      ],
    });
    await settle();

    // Start constituent-frame jump (seq #42), leave jumpToSeq in flight, and immediately switch back to J1939.
    byId('inspector-j1939-frame-row')!.click();
    await settle();
    const inFlightJump = httpMock.match((r) => r.url.startsWith('api/runs/run-int-1/can/frames'));
    expect(inFlightJump.length).toBeGreaterThan(0);

    byId('mode-j1939')!.click();
    await settle();

    // Start a brand-new live run-2 with seq #42 present in live frames.
    const retention2 = {
      ...retention1,
      recording: true,
      closed: false,
      total_frames: 45,
      retained_frames: 45,
      latest_seq: 45,
    };
    fake.last().send({
      type: 'session',
      stream_seq: 3,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      session: makeSession('run-int-2', true, 45),
    });
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-int-2',
      networks: ['CAN1'],
      frames: [
        [42, 10, 0, 0x123, 0, 2, 'AA00'],
        [45, 20, 0, 0x456, 0, 2, 'BB11'],
      ],
      latest_seq: 45,
      client_dropped: 0,
      has_more: false,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    });
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-int-2/can/summary'))) {
      r.flush({ format: 1, retention: retention2, networks: [] });
    }
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-int-2/can/buckets'))) {
      r.flush({
        retention: retention2,
        from_ns: 1_000_000,
        to_ns: 20_000_000,
        from_ms: 1,
        to_ms: 20,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-int-2/can/j1939/messages?'),
    )) {
      r.flush({
        retention: retention2,
        networks: ['CAN1'],
        items: [msg1],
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
    await settle();

    // Switching to Raw CAN on run-2 must NOT let the abandoned run-1 raw-seq #42 jump hijack selection!
    byId('mode-raw')!.click();
    await settle();
    expect(byId('can-inspector')).toBeNull();
  });
});
