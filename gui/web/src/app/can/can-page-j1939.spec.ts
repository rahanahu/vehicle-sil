import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { convertToParamMap } from '@angular/router';
import type { CanJ1939MessageItem } from '@vehicle-sil/gui-client';
import type { CanJ1939MessageDetailResponse } from '@vehicle-sil/gui-client/can';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { GUI_CLIENT } from '../core/session/gui-client';
import { LIVE_UPDATE_THROTTLE_MS } from './can-page';
import {
  canBucketsPage,
  canFramesPage,
  canJ1939Message,
  canNetSummary,
  canRetention,
  canSummaryResponse,
  createCanPageHarness,
} from './can-page-test-harness';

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
    const retention = canRetention({ chunk_count: 2, latest_ms: 30 });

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

    httpMock
      .expectOne('api/runs/run-j1939-ui/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('CAN1', 8), canNetSummary('CAN2', 2)]));
    await settle();

    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-j1939-ui/can/buckets'))
      .flush(canBucketsPage(retention, 1, 30));

    const bamMsg = canJ1939Message({
      last_seq: 8,
      at_ns: 8_000_000n,
      at_ms: 8,
      started_at_ns: 1_000_000n,
      started_at_ms: 1,
      transport: 'bam',
      priority: 7,
      pgn: 0xfeca,
      pgn_hex: '0xFECA',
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
      data: '101112131415161718191A1B1C1D1E1F20212223',
    });
    const rtsMsg = canJ1939Message({
      seq: 20,
      first_seq: 20,
      last_seq: 25,
      at_ns: 22_000_000n,
      at_ms: 22,
      started_at_ns: 20_000_000n,
      started_at_ms: 20,
      ack_at_ns: 30_000_000n,
      ack_at_ms: 30,
      transport: 'rts_cts',
      priority: 7,
      pgn: 0xfece,
      pgn_hex: '0xFECE',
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
      data: '0102030405060708090A0B0C0D0E',
    });
    const abortedMsg = canJ1939Message({
      seq: 30,
      first_seq: 30,
      last_seq: 31,
      at_ns: 31_000_000n,
      at_ms: 31,
      started_at_ns: 30_000_000n,
      started_at_ms: 30,
      network: 'CAN2',
      transport: 'rts_cts',
      status: 'aborted_by_receiver',
      abort_reason: 2,
      priority: 7,
      pgn: 0xfeeb,
      pgn_hex: '0xFEEB',
      sa: 0x21,
      sa_hex: '0x21',
      da: 0x10,
      da_hex: '0x10',
      da_kind: 'specific',
      length: 0,
      expected_length: 20,
      packets_expected: 3,
      frame_count: 2,
      data: '',
    });

    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-j1939-ui/can/j1939/messages'))
      .flush(
        canFramesPage(retention, {
          networks: ['CAN1', 'CAN2'],
          items: [bamMsg, rtsMsg, abortedMsg],
          cursor_at_ns: null,
          skipped_non_j1939_frames: 2,
        }),
      );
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
      req.flush(canFramesPage(retention, { items: [rawCtsItem] }));
    }
    await settle();
    expect(byId('can-trace-table')?.getAttribute('data-mode')).toBe('raw');
    expect(byId('can-row')?.getAttribute('data-seq')).toBe('21');
    expect(byId('inspector-raw-id')?.textContent).toContain('0x1CEC1021');
  });

  it('shows degraded-mode banner for 400 unsupported backend, immediately loads raw rows, and switches to Raw CAN in 1 click (BF-4)', async () => {
    const retention = canRetention({ retained_bytes: 1024, total_frames: 1, latest_ms: 1 });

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

    httpMock.expectOne('api/runs/run-unsup/can/summary').flush(canSummaryResponse(retention));
    await settle();

    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-unsup/can/buckets'))
      .flush(canBucketsPage(retention, 1, 1));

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
      req.flush(
        canFramesPage(retention, {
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
        }),
      );
    }
    await settle();

    const banner = byId('can-j1939-degraded');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('data-degraded-reason')).toBe('unsupported-backend');
    expect(allById('can-row')).toHaveLength(1);
    byId('can-j1939-degraded-raw-btn')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-unsup/can/'))) {
      req.flush(
        canFramesPage(retention, {
          buckets: [],
          from_ns: 1_000_000,
          to_ns: 1_000_000,
          from_ms: 1,
          to_ms: 1,
          approximate: false,
          complete: true,
        }),
      );
    }
    await settle();
    expect(byId('mode-raw')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('can-j1939-degraded')).toBeNull();
  });

  it('preserves ?at= focus on server replay J1939 -> Raw CAN switch and never lets ?at= hijack constituent-frame jump (BF-3 & BF-4)', async () => {
    const retention = canRetention({ total_frames: 520, latest_ms: 50 });
    const rtsMsg = canJ1939Message({
      seq: 490,
      first_seq: 490,
      last_seq: 495,
      ack_at_ns: 15_000_000n,
      ack_at_ms: 15,
      pgn: 0xfece,
      pgn_hex: '0x0FECE',
      priority: 6,
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific' as const,
      transport: 'rts_cts' as const,
      status: 'complete' as const,
      expected_length: 14,
      length: 14,
      data: '0102030405060708090A0B0C0D0E',
      frame_count: 6,
      packets_expected: 2,
      packets_received: 2,
    });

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

    httpMock.expectOne('api/runs/run-bf34/can/summary').flush(canSummaryResponse(retention));
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-bf34/can/buckets'))) {
      r.flush(canBucketsPage(retention, 1, 50));
    }
    const j1939Init = httpMock.match((r) =>
      r.url.startsWith('api/runs/run-bf34/can/j1939/messages?'),
    );
    expect(j1939Init.length).toBeGreaterThan(0);
    for (const req of j1939Init) {
      req.flush(
        canFramesPage(retention, {
          items: req.request.url.includes('direction=forward') ? [rtsMsg] : [],
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-bf34/can/j1939/messages?'),
    )) {
      req.flush(canFramesPage(retention, { cursor_at_ns: null, skipped_non_j1939_frames: 0 }));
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
    seqJumpReqs[0].flush(
      canFramesPage(retention, {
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
      }),
    );
    // F-5: jumpToRawConstituentFrame refreshes /can/buckets to unfiltered {} (no extended=true)
    const rawJumpBuckets = httpMock.expectOne(
      (r) => r.url.startsWith('api/runs/run-bf34/can/buckets') && !r.url.includes('extended=true'),
    );
    rawJumpBuckets.flush(canBucketsPage(retention, 1, 50));
    await settle();
    // ?at=10 focusEffect must NOT hijack selectedFrame to seq=480!
    expect(byId('inspector-raw-id')?.textContent).toContain('0x1CEC1021');

    // BF-4: switch J1939 -> Raw CAN preserves ?at=10 focus via from_ms=10 (NOT tail queryLatest)!
    byId('mode-j1939')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-bf34/can/'))) {
      req.flush(
        canFramesPage(retention, {
          items: [rtsMsg],
          buckets: [],
          from_ns: 1_000_000,
          to_ns: 50_000_000,
          from_ms: 1,
          to_ms: 50,
          approximate: false,
          complete: true,
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();

    byId('mode-raw')!.click();
    await settle();
    const rawSwitchReqs = httpMock
      .match((r) => r.url.startsWith('api/runs/run-bf34/can/frames'))
      .filter((t) => !t.cancelled);
    expect(rawSwitchReqs.length).toBeGreaterThan(0);
    expect(rawSwitchReqs[0].request.url).toContain('from_ms=10');
    expect(rawSwitchReqs[0].request.url).toContain('direction=forward');
    for (const req of rawSwitchReqs) {
      req.flush(canFramesPage(retention));
    }
    for (const req of httpMock
      .match((r) => r.url.startsWith('api/runs/run-bf34/can/'))
      .filter((t) => !t.cancelled)) {
      req.flush(
        canFramesPage(retention, {
          buckets: [],
          from_ns: 1_000_000,
          to_ns: 50_000_000,
          from_ms: 1,
          to_ms: 50,
          approximate: false,
          complete: true,
        }),
      );
    }
    await settle();
  });

  it('auto-updates open J1939 Inspector when live transfer transitions in_progress -> complete and recovers from 503 teardown (BF-1 & BF-2)', async () => {
    const ok = { ok: true, reason: null, message: null, caution: null };
    const retention = canRetention({
      recording: true,
      retained_bytes: 2048,
      total_frames: 2,
      oldest_ms: 30,
      latest_ms: 35,
    });
    const inProgressMsg = canJ1939Message({
      last_seq: 2,
      at_ns: 35_000_000n,
      at_ms: 35,
      started_at_ns: 30_000_000n,
      started_at_ms: 30,
      pgn: 0xfece,
      pgn_hex: '0x0FECE',
      priority: 6,
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific' as const,
      transport: 'rts_cts' as const,
      status: 'in_progress' as const,
      expected_length: 20,
      length: 0,
      data: '',
      frame_count: 2,
      packets_expected: 3,
      packets_received: 0,
    });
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
      vehicle_sil_gui: 7,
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
      r.flush(canBucketsPage(retention, 30, 35, { format: 1, networks: [] }));
    }
    await settle();

    // Switch to J1939 mode and receive initial in_progress row
    byId('mode-j1939')!.click();
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-live-bf12/can/buckets'),
    )) {
      r.flush(canBucketsPage(retention, 30, 35));
    }
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-live-bf12/can/j1939/messages?'))
      .flush(
        canFramesPage(retention, {
          items: [inProgressMsg],
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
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
      r.flush(
        canSummaryResponse({ ...retention, total_frames: 4, retained_frames: 4, latest_seq: 4 }),
      );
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
    harness.sendSession(
      {
        ...baseSession,
        state: 'ended',
        phase: 'ended',
        timeline_url: 'api/timeline/run-live-bf12',
        launcher: { ...baseSession.launcher, running: false, process_alive: false, exit_code: 0 },
        can: { ...baseSession.can, state: 'ended', total_frames: 6, kept_frames: 6, latest_seq: 6 },
      },
      3,
    );
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    for (const r of httpMock
      .match((req) => req.url.startsWith('api/runs/run-live-bf12/can/summary'))
      .filter((t) => !t.cancelled)) {
      r.flush(
        canSummaryResponse({
          ...retention,
          recording: false,
          closed: true,
          total_frames: 6,
          retained_frames: 6,
          latest_seq: 6,
        }),
      );
    }
    await settle();
    for (const r of httpMock
      .match((req) => req.url.startsWith('api/runs/run-live-bf12/can/buckets'))
      .filter((t) => !t.cancelled)) {
      r.flush(
        canBucketsPage(
          {
            ...retention,
            recording: false,
            closed: true,
            total_frames: 6,
            retained_frames: 6,
            latest_seq: 6,
          },
          30,
          50,
        ),
      );
    }
    const finalListReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-live-bf12/can/j1939/messages?'),
    );
    finalListReq.flush(
      canFramesPage(
        {
          ...retention,
          recording: false,
          closed: true,
          total_frames: 6,
          retained_frames: 6,
          latest_seq: 6,
        },
        { items: [completeMsg], cursor_at_ns: null, skipped_non_j1939_frames: 0 },
      ),
    );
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
    const retention = canRetention({ retained_bytes: 8192, total_frames: 500, latest_ms: 50 });
    const rtsMsg = canJ1939Message({
      seq: 10,
      first_seq: 490,
      last_seq: 492,
      started_at_ns: 9_000_000n,
      started_at_ms: 9,
      ack_at_ns: 11_000_000n,
      ack_at_ms: 11,
      transport: 'rts_cts',
      priority: 6,
      pgn: 0xfece,
      pgn_hex: '0xFECE',
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific',
      length: 4,
      expected_length: 4,
      data: '01020304',
    });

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

    httpMock.expectOne('api/runs/run-empty-jump/can/summary').flush(canSummaryResponse(retention));
    await settle();

    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-empty-jump/can/buckets'),
    )) {
      r.flush(canBucketsPage(retention, 1, 50));
    }
    const j1939Init = httpMock.match((req) =>
      req.url.startsWith('api/runs/run-empty-jump/can/j1939/messages?'),
    );
    expect(j1939Init.length).toBeGreaterThan(0);
    for (const r of j1939Init) {
      r.flush(
        canFramesPage(retention, {
          items: r.request.url.includes('direction=forward') ? [rtsMsg] : [],
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-empty-jump/can/j1939/messages?'),
    )) {
      r.flush(canFramesPage(retention, { cursor_at_ns: null, skipped_non_j1939_frames: 0 }));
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
      req.flush(canFramesPage(retention, { requested_evicted: true }));
    }
    await settle();
    // Flush any fallback backward query from jumpToSeq when forward returned 0 rows.
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-empty-jump/can/frames'),
    )) {
      req.flush(canFramesPage(retention, { requested_evicted: true }));
    }
    await settle();

    // Switching back to J1939 and then Raw CAN must recover ?at=10 via from_ms=10 (not stay blocked).
    byId('mode-j1939')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-empty-jump/can/'))) {
      if (req.cancelled) continue;
      req.flush(
        canFramesPage(retention, {
          items: [rtsMsg],
          buckets: [],
          from_ns: 1_000_000,
          to_ns: 50_000_000,
          from_ms: 1,
          to_ms: 50,
          approximate: false,
          complete: true,
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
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
    const retention1 = canRetention({ total_frames: 50, latest_ms: 50 });
    const msg1 = canJ1939Message({
      first_seq: 42,
      last_seq: 42,
      at_ns: 42_000_000n,
      at_ms: 42,
      started_at_ns: 42_000_000n,
      started_at_ms: 42,
      priority: 6,
      sa: 0x00,
      packets_expected: 0,
      packets_received: 0,
    });

    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 7,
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
      r.flush(canBucketsPage(retention1, 1, 50, { format: 1, networks: [] }));
    }
    await settle();

    byId('mode-j1939')!.click();
    await settle();

    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-int-1/can/buckets'))) {
      r.flush(canBucketsPage(retention1, 1, 50));
    }
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-int-1/can/j1939/messages?'))
      .flush(
        canFramesPage(retention1, {
          items: [msg1],
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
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
    harness.sendSession(makeSession('run-int-2', true, 45), 3);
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

    for (const r of httpMock
      .match((req) => req.url.startsWith('api/runs/run-int-2/can/summary'))
      .filter((t) => !t.cancelled)) {
      r.flush(canSummaryResponse(retention2));
    }
    await settle();
    for (const r of httpMock
      .match((req) => req.url.startsWith('api/runs/run-int-2/can/buckets'))
      .filter((t) => !t.cancelled)) {
      r.flush(canBucketsPage(retention2, 1, 20));
    }
    for (const r of httpMock
      .match((req) => req.url.startsWith('api/runs/run-int-2/can/j1939/messages?'))
      .filter((t) => !t.cancelled)) {
      r.flush(
        canFramesPage(retention2, {
          items: [msg1],
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();

    // Switching to Raw CAN on run-2 must NOT let the abandoned run-1 raw-seq #42 jump hijack selection!
    byId('mode-raw')!.click();
    await settle();
    expect(byId('can-inspector')).toBeNull();
  });

  describe('concurrent RTS/CTS Raw -> J1939 switch', () => {
    const concurrentRetention = canRetention({ total_frames: 10, oldest_ms: 10, latest_ms: 19 });
    const concurrentRawItems = [
      {
        seq: 1,
        at_ns: 10_000_000,
        at_ms: 10,
        network: 'CAN1',
        id: 0x1cec2110,
        id_hex: '0x1CEC2110',
        extended: true,
        dlc: 8,
        data: '100E000202CEFE00',
        rtr: false,
        fd: false,
        j1939: null,
      },
      {
        seq: 2,
        at_ns: 11_000_000,
        at_ms: 11,
        network: 'CAN1',
        id: 0x1cec1021,
        id_hex: '0x1CEC1021',
        extended: true,
        dlc: 8,
        data: '100E000202D0FE00',
        rtr: false,
        fd: false,
        j1939: null,
      },
      {
        seq: 3,
        at_ns: 12_000_000,
        at_ms: 12,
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
      {
        seq: 4,
        at_ns: 13_000_000,
        at_ms: 13,
        network: 'CAN1',
        id: 0x1cec2110,
        id_hex: '0x1CEC2110',
        extended: true,
        dlc: 8,
        data: '110201FFFFD0FE00',
        rtr: false,
        fd: false,
        j1939: null,
      },
      {
        seq: 5,
        at_ns: 14_000_000,
        at_ms: 14,
        network: 'CAN1',
        id: 0x1ceb2110,
        id_hex: '0x1CEB2110',
        extended: true,
        dlc: 8,
        data: '01A1A2A3A4A5A6A7',
        rtr: false,
        fd: false,
        j1939: null,
      },
      {
        seq: 6,
        at_ns: 15_000_000,
        at_ms: 15,
        network: 'CAN1',
        id: 0x1ceb1021,
        id_hex: '0x1CEB1021',
        extended: true,
        dlc: 8,
        data: '01B1B2B3B4B5B6B7',
        rtr: false,
        fd: false,
        j1939: null,
      },
      {
        seq: 7,
        at_ns: 16_000_000,
        at_ms: 16,
        network: 'CAN1',
        id: 0x1ceb2110,
        id_hex: '0x1CEB2110',
        extended: true,
        dlc: 8,
        data: '02A8A9AAABACADAE',
        rtr: false,
        fd: false,
        j1939: null,
      },
      {
        seq: 8,
        at_ns: 17_000_000,
        at_ms: 17,
        network: 'CAN1',
        id: 0x1ceb1021,
        id_hex: '0x1CEB1021',
        extended: true,
        dlc: 8,
        data: '02B8B9BABBBCBDBE',
        rtr: false,
        fd: false,
        j1939: null,
      },
      {
        seq: 9,
        at_ns: 18_000_000,
        at_ms: 18,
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
      {
        seq: 10,
        at_ns: 19_000_000,
        at_ms: 19,
        network: 'CAN1',
        id: 0x1cec2110,
        id_hex: '0x1CEC2110',
        extended: true,
        dlc: 8,
        data: '130E0002FFD0FE00',
        rtr: false,
        fd: false,
        j1939: null,
      },
    ];
    const transferA: CanJ1939MessageItem = canJ1939Message({
      seq: 1,
      first_seq: 1,
      last_seq: 9,
      started_at_ns: 10_000_000n,
      started_at_ms: 10,
      at_ns: 16_000_000n,
      at_ms: 16,
      ack_at_ns: 18_000_000n,
      ack_at_ms: 18,
      network: 'CAN1',
      transport: 'rts_cts',
      priority: 7,
      pgn: 0xfece,
      pgn_hex: '0xFECE',
      sa: 0x10,
      sa_hex: '0x10',
      da: 0x21,
      da_hex: '0x21',
      da_kind: 'specific',
      length: 14,
      expected_length: 14,
      packets_expected: 2,
      packets_received: 2,
      frame_count: 5,
      data: 'A1A2A3A4A5A6A7A8A9AAABACADAE',
    });
    const transferB: CanJ1939MessageItem = canJ1939Message({
      seq: 2,
      first_seq: 2,
      last_seq: 10,
      started_at_ns: 11_000_000n,
      started_at_ms: 11,
      at_ns: 17_000_000n,
      at_ms: 17,
      ack_at_ns: 19_000_000n,
      ack_at_ms: 19,
      network: 'CAN1',
      transport: 'rts_cts',
      priority: 7,
      pgn: 0xfed0,
      pgn_hex: '0xFED0',
      sa: 0x21,
      sa_hex: '0x21',
      da: 0x10,
      da_hex: '0x10',
      da_kind: 'specific',
      length: 14,
      expected_length: 14,
      packets_expected: 2,
      packets_received: 2,
      frame_count: 5,
      data: 'B1B2B3B4B5B6B7B8B9BABBBCBDBE',
    });

    const makeDetailPayload = (
      msg: CanJ1939MessageItem,
      seqs: readonly number[],
      overrides: Partial<CanJ1939MessageDetailResponse> = {},
    ) => ({
      retention: concurrentRetention,
      networks: ['CAN1'],
      found: true,
      evicted: false,
      partial_frames_evicted: false,
      message: msg,
      frames: seqs.map((seq, idx) => ({
        frame: concurrentRawItems[seq - 1],
        role: idx === 0 ? 'rts' : idx === 1 ? 'cts' : idx === seqs.length - 1 ? 'eom_ack' : 'dt',
        tp_seq: idx === 2 ? 1 : idx === 3 ? 2 : null,
        retransmit: false,
        conflicting: false,
        bad_packet: false,
        from_responder: idx === 1 || idx === seqs.length - 1,
        direction: idx === 1 || idx === seqs.length - 1 ? 'responder' : 'initiator',
      })),
      ...overrides,
    });

    const detailA = makeDetailPayload(transferA, [1, 3, 5, 7, 9]);
    const detailB = makeDetailPayload(transferB, [2, 4, 6, 8, 10]);

    const setupConcurrentReplay = async (runId: string) => {
      queryParams$.next(convertToParamMap({ timeline: `api/timeline/${runId}`, mode: 'raw' }));
      await settle();

      for (const req of httpMock.match('api/can-codecs')) {
        req.flush(
          harness.codecListPayload([
            {
              id: 'j1939-can1',
              network: 'CAN1',
              filename: 'j1939.yaml',
              format: 'yaml',
              source_kind: 'file',
              file: 'j1939.yaml',
              message_count: 2,
              raw_count: 0,
              j1939_count: 2,
            },
          ]),
        );
      }
      httpMock.expectOne(`api/timeline/${runId}`).flush({
        vehicle_sil_timeline: 2,
        run_id: runId,
        scenario: { name: 'Concurrent RTS/CTS', status: 'passed' },
        recorded_to_ms: 19,
        can_networks: ['CAN1'],
        can_frames: [],
        can_log: { format: 1, ...concurrentRetention },
      });
      await settle();

      httpMock
        .expectOne(`api/runs/${runId}/can/summary`)
        .flush(canSummaryResponse(concurrentRetention, [canNetSummary('CAN1', 10)]));
      await settle();

      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/buckets`))) {
        req.flush(canBucketsPage(concurrentRetention, 10, 19));
      }
      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/frames`))) {
        req.flush(canFramesPage(concurrentRetention, { items: concurrentRawItems }));
      }
      for (const req of httpMock.match('api/can-codecs/decode-batch')) {
        req.flush({ results: [] });
      }
      await settle();
    };

    const unmatchedRawDecodeResponse = {
      kind: 'raw',
      network: 'CAN1',
      matched: false,
      status: 'unmatched',
      transfer_status: null,
      source_id: null,
      filename: null,
      definition: null,
      payload_length: 8,
      expected_length: null,
      reason: null,
      signals: [],
    };

    const flushUnmatchedRawDecode = async () => {
      for (const req of httpMock.match('api/can-codecs/decode')) {
        if (!req.cancelled) req.flush(unmatchedRawDecodeResponse);
      }
      for (const req of httpMock.match('api/can-codecs/decode-batch')) {
        if (!req.cancelled) req.flush({ results: [] });
      }
      await settle();
    };

    const flushJ1939ListForSwitch = async (runId: string) => {
      for (let round = 0; round < 3; round++) {
        for (const req of httpMock.match((r) =>
          r.url.startsWith(`api/runs/${runId}/can/buckets`),
        )) {
          req.flush(canBucketsPage(concurrentRetention, 10, 19));
        }
        const listReqs = httpMock.match((r) =>
          r.url.startsWith(`api/runs/${runId}/can/j1939/messages?`),
        );
        if (listReqs.length === 0) break;
        for (const req of listReqs) {
          req.flush(
            canFramesPage(concurrentRetention, {
              items: req.request.url.includes('direction=forward')
                ? [transferA, transferB]
                : req.request.url.includes('before_ms=')
                  ? []
                  : [transferA, transferB],
              cursor_at_ns: null,
              skipped_non_j1939_frames: 0,
            }),
          );
        }
        await settle();
      }
    };

    it('selects Transfer A for #1,#3,#5,#7,#9 and Transfer B for #2,#4,#6,#8,#10 via switchModeFromInspector()', async () => {
      const runId = 'run-concurrent-10';
      await setupConcurrentReplay(runId);

      for (let seq = 1; seq <= 10; seq++) {
        const rawRow = harness
          .el()
          .querySelector<HTMLElement>(`[data-testid="can-row"][data-seq="${seq}"]`);
        expect(rawRow, `raw row #${seq} should render`).not.toBeNull();
        rawRow!.click();
        await settle();
        await flushUnmatchedRawDecode();

        const switchBtn = byId('inspector-switch-j1939');
        expect(switchBtn, `switch button for raw #${seq}`).not.toBeNull();
        switchBtn!.click();
        await settle();
        await flushJ1939ListForSwitch(runId);

        const isInterior = seq >= 3 && seq <= 8;
        if (isInterior) {
          // Ambiguous interior seqs (#3..#8) must query both candidate details to verify ownership
          const probeA = httpMock.expectOne(`api/runs/${runId}/can/j1939/messages/1`);
          const probeB = httpMock.expectOne(`api/runs/${runId}/can/j1939/messages/2`);
          // Flush in reverse order (B before A) to prove order independence
          probeB.flush(detailB);
          probeA.flush(detailA);
          await settle();
        }

        const expectedSeq = seq % 2 === 1 ? 1 : 2;
        const expectedPgn = seq % 2 === 1 ? '0xFECE' : '0xFED0';
        const expectedSa = seq % 2 === 1 ? '0x10' : '0x21';
        const expectedDetail = seq % 2 === 1 ? detailA : detailB;

        // Inspector detail fetch for the selected transfer
        const inspectorDetail = httpMock.expectOne(
          `api/runs/${runId}/can/j1939/messages/${expectedSeq}`,
        );
        inspectorDetail.flush(expectedDetail);
        for (const req of httpMock.match('api/can-codecs/decode')) {
          req.flush({ ...unmatchedRawDecodeResponse, kind: 'j1939', payload_length: 14 });
        }
        await settle();

        expect(byId('can-inspector')?.getAttribute('data-inspector-kind')).toBe('j1939-message');
        expect(byId('inspector-pgn')?.textContent, `raw #${seq} PGN`).toContain(expectedPgn);
        expect(byId('inspector-sa')?.textContent, `raw #${seq} SA`).toContain(expectedSa);

        // Return to Raw mode for the next frame
        byId('mode-raw')!.click();
        await settle();
        for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/`))) {
          if (req.request.url.includes('/buckets')) {
            req.flush(canBucketsPage(concurrentRetention, 10, 19));
          } else if (req.request.url.includes('/frames')) {
            req.flush(canFramesPage(concurrentRetention, { items: concurrentRawItems }));
          }
        }
        for (const req of httpMock.match('api/can-codecs/decode-batch')) {
          req.flush({ results: [] });
        }
        await settle();
      }
    });

    it('does not auto-select another transfer when constituent-frame ownership cannot be determined', async () => {
      const runId = 'run-concurrent-unresolvable';
      await setupConcurrentReplay(runId);

      // Select raw #3 (A's CTS with reversed SA/DA matching B) and switch to J1939 tab
      const row3 = harness.el().querySelector<HTMLElement>('[data-testid="can-row"][data-seq="3"]');
      row3!.click();
      await settle();
      await flushUnmatchedRawDecode();

      byId('inspector-switch-j1939')!.click();
      await settle();
      await flushJ1939ListForSwitch(runId);

      // Simulate Transfer A detail failing (500) while Transfer B detail succeeds without #3
      httpMock
        .expectOne(`api/runs/${runId}/can/j1939/messages/1`)
        .flush(
          { error: { code: 'internal', message: 'detail unavailable' } },
          { status: 500, statusText: 'Internal Server Error' },
        );
      httpMock.expectOne(`api/runs/${runId}/can/j1939/messages/2`).flush(detailB);
      await settle();

      // Must NOT auto-select Transfer B (nor guess Transfer A)
      expect(byId('can-inspector')).toBeNull();

      // Repeat for evicted/empty constituent frame lists on both candidates
      byId('mode-raw')!.click();
      await settle();
      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/`))) {
        if (req.request.url.includes('/buckets')) {
          req.flush(canBucketsPage(concurrentRetention, 10, 19));
        } else if (req.request.url.includes('/frames')) {
          req.flush(canFramesPage(concurrentRetention, { items: concurrentRawItems }));
        }
      }
      await settle();

      harness.el().querySelector<HTMLElement>('[data-testid="can-row"][data-seq="4"]')!.click();
      await settle();
      await flushUnmatchedRawDecode();

      byId('inspector-switch-j1939')!.click();
      await settle();
      await flushJ1939ListForSwitch(runId);

      httpMock
        .expectOne(`api/runs/${runId}/can/j1939/messages/1`)
        .flush(makeDetailPayload(transferA, [], { partial_frames_evicted: true }));
      httpMock
        .expectOne(`api/runs/${runId}/can/j1939/messages/2`)
        .flush(makeDetailPayload(transferB, [], { partial_frames_evicted: true }));
      await settle();

      expect(byId('can-inspector')).toBeNull();
    });

    it('ignores stale detail responses when user switches row, mode, or Run while waiting', async () => {
      const runId = 'run-concurrent-race-1';
      await setupConcurrentReplay(runId);

      // 1. Row-selection race: start switch from raw #3, then manually click Transfer B before probes settle
      harness.el().querySelector<HTMLElement>('[data-testid="can-row"][data-seq="3"]')!.click();
      await settle();
      await flushUnmatchedRawDecode();

      byId('inspector-switch-j1939')!.click();
      await settle();
      await flushJ1939ListForSwitch(runId);

      const probeA1 = httpMock.expectOne(`api/runs/${runId}/can/j1939/messages/1`);
      const probeB1 = httpMock.expectOne(`api/runs/${runId}/can/j1939/messages/2`);

      // User clicks Transfer B row directly while probes are still in flight
      harness.el().querySelector<HTMLElement>('[data-testid="can-row"][data-seq="2"]')!.click();
      await settle();
      expect(probeA1.cancelled).toBe(true);
      expect(probeB1.cancelled).toBe(true);
      httpMock.expectOne(`api/runs/${runId}/can/j1939/messages/2`).flush(detailB);
      await settle();
      expect(byId('inspector-pgn')?.textContent).toContain('0xFED0');

      // 2. Mode-switch race (with deferred client promise that resolves AFTER abort to test generation guard)
      byId('mode-raw')!.click();
      await settle();
      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/`))) {
        if (req.request.url.includes('/buckets')) {
          req.flush(canBucketsPage(concurrentRetention, 10, 19));
        } else if (req.request.url.includes('/frames')) {
          req.flush(canFramesPage(concurrentRetention, { items: concurrentRawItems }));
        }
      }
      await settle();

      const guiClient = TestBed.inject(GUI_CLIENT);
      const deferredResolvers: ((resp: CanJ1939MessageDetailResponse) => void)[] = [];
      const detailSpy = vi.spyOn(guiClient, 'getCanJ1939MessageDetail').mockImplementation(
        () =>
          new Promise<CanJ1939MessageDetailResponse>((resolve) => {
            deferredResolvers.push(resolve);
          }),
      );

      harness.el().querySelector<HTMLElement>('[data-testid="can-row"][data-seq="3"]')!.click();
      await settle();
      await flushUnmatchedRawDecode();

      byId('inspector-switch-j1939')!.click();
      await settle();
      await flushJ1939ListForSwitch(runId);
      expect(deferredResolvers).toHaveLength(2);

      // Switch back to Raw before deferred probes resolve
      byId('mode-raw')!.click();
      await settle();
      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/`))) {
        if (req.request.url.includes('/buckets')) {
          req.flush(canBucketsPage(concurrentRetention, 10, 19));
        } else if (req.request.url.includes('/frames')) {
          req.flush(canFramesPage(concurrentRetention, { items: concurrentRawItems }));
        }
      }
      await settle();

      // Now resolve the stale probes late -> MUST NOT overwrite selection or reopen J1939 inspector
      deferredResolvers[0](detailA as CanJ1939MessageDetailResponse);
      deferredResolvers[1](detailB as CanJ1939MessageDetailResponse);
      await settle();
      expect(byId('mode-raw')?.getAttribute('aria-pressed')).toBe('true');
      expect(byId('can-inspector')).toBeNull();

      // 3. Run/Replay switch race: start switch from raw #3 on run-1, navigate to run-2 before probes resolve
      deferredResolvers.length = 0;
      harness.el().querySelector<HTMLElement>('[data-testid="can-row"][data-seq="3"]')!.click();
      await settle();
      await flushUnmatchedRawDecode();

      byId('inspector-switch-j1939')!.click();
      await settle();
      await flushJ1939ListForSwitch(runId);
      expect(deferredResolvers).toHaveLength(2);

      // Navigate to a different Run replay while probes for run-1 are still pending
      const runId2 = 'run-concurrent-race-2';
      queryParams$.next(convertToParamMap({ timeline: `api/timeline/${runId2}`, mode: 'j1939' }));
      await settle();
      httpMock.expectOne(`api/timeline/${runId2}`).flush({
        vehicle_sil_timeline: 2,
        run_id: runId2,
        scenario: { name: 'Other Run', status: 'passed' },
        recorded_to_ms: 19,
        can_networks: ['CAN1'],
        can_frames: [],
        can_log: { format: 1, ...concurrentRetention },
      });
      await settle();
      httpMock
        .expectOne(`api/runs/${runId2}/can/summary`)
        .flush(canSummaryResponse(concurrentRetention, [canNetSummary('CAN1', 10)]));
      await settle();
      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId2}/can/buckets`))) {
        req.flush(canBucketsPage(concurrentRetention, 10, 19));
      }
      for (const req of httpMock.match((r) =>
        r.url.startsWith(`api/runs/${runId2}/can/j1939/messages?`),
      )) {
        req.flush(
          canFramesPage(concurrentRetention, {
            items: [transferA, transferB],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
      await settle();

      // Resolve stale run-1 probes late -> MUST NOT select anything on run-2
      deferredResolvers[0](detailA as CanJ1939MessageDetailResponse);
      deferredResolvers[1](detailB as CanJ1939MessageDetailResponse);
      await settle();
      expect(byId('can-inspector')).toBeNull();

      detailSpy.mockRestore();
    });

    it('aborts in-flight detail probes on filter edit and rejects stale responses after filter clear-back ABA', async () => {
      const runId = 'run-concurrent-filter-aba';
      await setupConcurrentReplay(runId);

      // 1. Real HttpClient probes must be aborted immediately when the user edits a J1939 filter
      harness.el().querySelector<HTMLElement>('[data-testid="can-row"][data-seq="3"]')!.click();
      await settle();
      await flushUnmatchedRawDecode();

      byId('inspector-switch-j1939')!.click();
      await settle();
      await flushJ1939ListForSwitch(runId);

      const probeA = httpMock.expectOne(`api/runs/${runId}/can/j1939/messages/1`);
      const probeB = httpMock.expectOne(`api/runs/${runId}/can/j1939/messages/2`);

      const pgnInput = byId<HTMLInputElement>('filter-j1939-pgn')!;
      pgnInput.value = 'FED0';
      pgnInput.dispatchEvent(new Event('input'));
      await settle();

      expect(probeA.cancelled).toBe(true);
      expect(probeB.cancelled).toBe(true);
      expect(byId('can-inspector')).toBeNull();

      // Clear filter back to empty and flush debounced J1939 refresh
      pgnInput.value = '';
      pgnInput.dispatchEvent(new Event('input'));
      await vi.advanceTimersByTimeAsync(400);
      await settle();
      await flushJ1939ListForSwitch(runId);

      // 2. ABA guard with deferred promises (ignoring signal): filter edit -> clear-back -> late resolve must NOT hijack selection
      byId('mode-raw')!.click();
      await settle();
      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/`))) {
        if (req.cancelled) continue;
        if (req.request.url.includes('/buckets')) {
          req.flush(canBucketsPage(concurrentRetention, 10, 19));
        } else if (req.request.url.includes('/frames')) {
          req.flush(canFramesPage(concurrentRetention, { items: concurrentRawItems }));
        }
      }
      await settle();

      const guiClient = TestBed.inject(GUI_CLIENT);
      const deferredResolvers: ((resp: CanJ1939MessageDetailResponse) => void)[] = [];
      const detailSpy = vi.spyOn(guiClient, 'getCanJ1939MessageDetail').mockImplementation(
        () =>
          new Promise<CanJ1939MessageDetailResponse>((resolve) => {
            deferredResolvers.push(resolve);
          }),
      );

      harness.el().querySelector<HTMLElement>('[data-testid="can-row"][data-seq="3"]')!.click();
      await settle();
      await flushUnmatchedRawDecode();

      byId('inspector-switch-j1939')!.click();
      await settle();
      await flushJ1939ListForSwitch(runId);
      expect(deferredResolvers).toHaveLength(2);

      // Edit filter to FED0, settle, then clear filter back to '' (ABA: searchCriteriaKey returns to initial value)
      const pgnInput2 = byId<HTMLInputElement>('filter-j1939-pgn')!;
      pgnInput2.value = 'FED0';
      pgnInput2.dispatchEvent(new Event('input'));
      await settle();

      pgnInput2.value = '';
      pgnInput2.dispatchEvent(new Event('input'));
      await vi.advanceTimersByTimeAsync(400);
      await settle();
      await flushJ1939ListForSwitch(runId);

      // Release stale pre-filter probes -> generation bumped on filter edit, so selection MUST remain null
      deferredResolvers[0](detailA as CanJ1939MessageDetailResponse);
      deferredResolvers[1](detailB as CanJ1939MessageDetailResponse);
      await settle();
      expect(byId('can-inspector')).toBeNull();

      detailSpy.mockRestore();
    });
  });

  describe('single-frame Raw -> J1939 switch seq matching', () => {
    const sfRetention = canRetention({
      total_frames: 301,
      oldest_seq: 1,
      latest_seq: 301,
      oldest_ms: 100,
      latest_ms: 100,
    });
    const raw301 = {
      seq: 301,
      at_ns: 100_000_000,
      at_ms: 100,
      network: 'CAN1',
      id: 0x18feca21,
      id_hex: '0x18FECA21',
      extended: true,
      dlc: 8,
      data: '00FF000000000000',
      rtr: false,
      fd: false,
      j1939: {
        pgn: 0xfeca,
        pgn_hex: '0xFECA',
        pdu1: false,
        sa: 0x21,
        sa_hex: '0x21',
        da: null,
        da_hex: null,
        da_kind: 'none' as const,
        priority: 6,
      },
    };
    const makeSingleJ1939 = (seq: number, pgn: number, pgnHex: string, sa: number, saHex: string) =>
      canJ1939Message({
        seq,
        first_seq: seq,
        last_seq: seq,
        at_ns: 100_000_000n,
        at_ms: 100,
        started_at_ns: 100_000_000n,
        started_at_ms: 100,
        network: 'CAN1',
        transport: 'single',
        pgn,
        pgn_hex: pgnHex,
        sa,
        sa_hex: saHex,
        da: null,
        da_hex: null,
        da_kind: 'none',
        data: '00FF000000000000',
      });
    const page1Items = Array.from({ length: 250 }, (_, idx) =>
      makeSingleJ1939(idx + 1, 0xfeee, '0xFEEE', 0x10, '0x10'),
    );
    const msg301 = makeSingleJ1939(301, 0xfeca, '0xFECA', 0x21, '0x21');

    const setupSingleFrameReplay = async (runId: string) => {
      queryParams$.next(convertToParamMap({ timeline: `api/timeline/${runId}`, mode: 'raw' }));
      await settle();

      for (const req of httpMock.match('api/can-codecs')) {
        req.flush(
          harness.codecListPayload([
            {
              id: 'j1939-can1-sf',
              network: 'CAN1',
              filename: 'j1939.yaml',
              format: 'yaml',
              source_kind: 'file',
              file: 'j1939.yaml',
              message_count: 2,
              raw_count: 0,
              j1939_count: 2,
            },
          ]),
        );
      }
      httpMock.expectOne(`api/timeline/${runId}`).flush({
        vehicle_sil_timeline: 2,
        run_id: runId,
        scenario: { name: 'Single-frame 301', status: 'passed' },
        recorded_to_ms: 100,
        can_networks: ['CAN1'],
        can_frames: [],
        can_log: { format: 1, ...sfRetention },
      });
      await settle();

      httpMock
        .expectOne(`api/runs/${runId}/can/summary`)
        .flush(canSummaryResponse(sfRetention, [canNetSummary('CAN1', 301)]));
      await settle();

      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/buckets`))) {
        req.flush(canBucketsPage(sfRetention, 100, 100));
      }
      for (const req of httpMock.match((r) => r.url.startsWith(`api/runs/${runId}/can/frames`))) {
        req.flush(canFramesPage(sfRetention, { items: [raw301] }));
      }
      for (const req of httpMock.match('api/can-codecs/decode-batch')) {
        req.flush({ results: [] });
      }
      await settle();
    };

    const switchFromRaw301 = async (
      runId: string,
      j1939Items: readonly CanJ1939MessageItem[],
      hasMore: boolean,
    ) => {
      const row301 = harness
        .el()
        .querySelector<HTMLElement>('[data-testid="can-row"][data-seq="301"]');
      expect(row301).not.toBeNull();
      row301!.click();
      await settle();
      for (const req of httpMock.match('api/can-codecs/decode')) {
        if (!req.cancelled) {
          req.flush({
            kind: 'raw',
            network: 'CAN1',
            matched: false,
            status: 'unmatched',
            transfer_status: null,
            source_id: null,
            filename: null,
            definition: null,
            payload_length: 8,
            expected_length: null,
            reason: null,
            signals: [],
          });
        }
      }
      await settle();

      byId('inspector-switch-j1939')!.click();
      await settle();

      for (let round = 0; round < 3; round++) {
        for (const req of httpMock.match((r) =>
          r.url.startsWith(`api/runs/${runId}/can/buckets`),
        )) {
          req.flush(canBucketsPage(sfRetention, 100, 100));
        }
        for (const req of httpMock.match('api/can-codecs/decode-batch')) {
          if (!req.cancelled) {
            req.flush({
              results: req.request.body.items.map(() => ({
                status: 'unmatched',
                transfer_status: null,
                source_id: null,
                message_name: null,
                total_signals: 0,
                error_count: 0,
                signals: [],
              })),
            });
          }
        }
        const listReqs = httpMock.match((r) =>
          r.url.startsWith(`api/runs/${runId}/can/j1939/messages?`),
        );
        if (listReqs.length === 0) break;
        for (const req of listReqs) {
          const isBackward = req.request.url.includes('before_ms=');
          req.flush(
            canFramesPage(sfRetention, {
              items: isBackward ? [] : j1939Items,
              has_more: isBackward ? false : hasMore,
              cursor_seq:
                isBackward || !hasMore ? null : (j1939Items[j1939Items.length - 1]?.seq ?? null),
              cursor_at_ns: isBackward || !hasMore ? null : 100_000_000,
              skipped_non_j1939_frames: 0,
            }),
          );
        }
        await settle();
      }
      for (const req of httpMock.match('api/can-codecs/decode-batch')) {
        if (!req.cancelled) {
          req.flush({
            results: req.request.body.items.map(() => ({
              status: 'unmatched',
              transfer_status: null,
              source_id: null,
              message_name: null,
              total_signals: 0,
              error_count: 0,
              signals: [],
            })),
          });
        }
      }
      await settle();
    };

    it('leaves Inspector unselected when switching from #301 and loaded J1939 page 1 only has #1..#250 (hasNewer=true)', async () => {
      const runId = 'run-sf-301-miss';
      await setupSingleFrameReplay(runId);

      await switchFromRaw301(runId, page1Items, true);

      expect(byId('mode-j1939')?.getAttribute('aria-pressed')).toBe('true');
      expect(byId('can-inspector')).toBeNull();
    });

    it('selects #301 when #301 is present in the loaded J1939 page', async () => {
      const runId = 'run-sf-301-hit';
      await setupSingleFrameReplay(runId);

      await switchFromRaw301(runId, [...page1Items.slice(240), msg301], false);

      httpMock.expectOne(`api/runs/${runId}/can/j1939/messages/301`).flush({
        retention: sfRetention,
        networks: ['CAN1'],
        found: true,
        evicted: false,
        partial_frames_evicted: false,
        message: msg301,
        frames: [
          {
            frame: raw301,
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
      for (const req of httpMock.match('api/can-codecs/decode')) {
        if (!req.cancelled) {
          req.flush({
            kind: 'j1939',
            network: 'CAN1',
            matched: false,
            status: 'unmatched',
            transfer_status: null,
            source_id: null,
            filename: null,
            definition: null,
            payload_length: 8,
            expected_length: null,
            reason: null,
            signals: [],
          });
        }
      }
      await settle();

      expect(byId('can-inspector')?.getAttribute('data-inspector-kind')).toBe('j1939-message');
      expect(byId('inspector-pgn')?.textContent).toContain('0xFECA');
      expect(byId('inspector-sa')?.textContent).toContain('0x21');
    });

    it('leaves Inspector unselected when loaded page has another row with same timestamp, PGN, and SA but different seq', async () => {
      const runId = 'run-sf-301-same-fields-diff-seq';
      await setupSingleFrameReplay(runId);

      const otherSeqSameFields = makeSingleJ1939(302, 0xfeca, '0xFECA', 0x21, '0x21');
      await switchFromRaw301(runId, [otherSeqSameFields], false);

      expect(byId('mode-j1939')?.getAttribute('aria-pressed')).toBe('true');
      expect(byId('can-inspector')).toBeNull();
    });
  });
});
