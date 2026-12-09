import { HttpTestingController } from '@angular/common/http/testing';
import { DestroyRef } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { convertToParamMap } from '@angular/router';
import { BATCH_MS, CanSummary } from '@vehicle-sil/gui-client';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { CanPage } from './can-page';
import { createCanPageHarness } from './can-page-test-harness';

describe('CanPage WS SSOT ring_log_backed, server .canlog replay (>20k Latest), and watchManual lifecycle', () => {
  const harness = createCanPageHarness();
  const { byId, text, rows, latestRows, settle } = harness;
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let queryParams$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let fixture: ComponentFixture<CanPage>;

  beforeEach(async () => {
    await harness.setup();
    ({ fake, httpMock, fixture, queryParams$ } = harness);
  });

  afterEach(() => {
    harness.teardown('full');
  });

  function sentTypes(): string[] {
    return fake
      .last()
      .sent.map((raw) => (typeof raw === 'string' ? JSON.parse(raw) : raw) as { type?: string })
      .map((m) => m.type ?? '');
  }

  function sendLiveHello(
    runId: string,
    ringLogBacked: boolean,
    canExtra: Partial<CanSummary> = {},
  ) {
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: {
        id: runId,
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
        timeline_url: null,
        intent: { record_can: true },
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
          networks: ['CAN0'],
          total_frames: 0,
          kept_frames: 0,
          oldest_seq: null,
          latest_seq: 0,
          ring_log_backed: ringLogBacked,
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
          ...canExtra,
        },
      },
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: runId, last_seq: 1 });
  }

  it('suppresses false buffer-drop banner when ring_log_backed=true (including disconnect/reconnect) and warns on legacy fallback', async () => {
    fake.last().open();
    sendLiveHello('run-ring', true);
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-ring',
      networks: ['CAN0'],
      frames: [[4_500, 450.0, 0, 0x100, 0, 2, 'AABB']],
      dropped: { total: 500, queue: 0, stream: 0, untimed: 0, buffer: 500, by_network: {} },
      client_dropped: 0,
      kept_frames: 4_000,
      oldest_seq: 501,
      latest_seq: 4_500,
      has_more: false,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    // Even BEFORE /can/summary responds (startup window / --no-variables), ZERO false red drop banner!
    expect(byId('can-dropped-banner')).toBeNull();
    expect(text('can-total-frames')).toContain('4500');

    // Flushing provisional /can/summary AND /can/buckets with dropped_frames=0 keeps both banners clean (B2)
    const provisionalRetention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 200_000,
      chunk_count: 4,
      total_frames: 4_500,
      retained_frames: 4_500,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4_500,
      oldest_at_ns: 0,
      latest_at_ns: 450_000_000,
      oldest_ms: 0,
      latest_ms: 450,
    };
    httpMock.expectOne('api/runs/run-ring/can/summary').flush({
      format: 1,
      retention: provisionalRetention,
      networks: [],
    });
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-ring/can/buckets'))
      .flush({
        retention: provisionalRetention,
        from_ns: 0,
        to_ns: 450_000_000,
        from_ms: 0,
        to_ms: 450,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    await settle();
    expect(byId('can-dropped-banner')).toBeNull();
    expect(byId('can-retention-evicted')).toBeNull();
    expect(text('can-buffered-frames')).toContain('4500');

    // Transient WS disconnect must NOT flash false drop banner and resets queryController
    fake.last().close(1006);
    await settle();
    expect(byId('can-dropped-banner')).toBeNull();

    // Reconnect into a legacy/standalone run with ring_log_backed=false -> true buffer drop banner shown!
    await vi.advanceTimersByTimeAsync(2_000);
    fake.last().open();
    sendLiveHello('run-legacy', false);
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-legacy',
      networks: ['CAN0'],
      frames: [[4_200, 420.0, 0, 0x100, 0, 2, 'CCDD']],
      dropped: { total: 200, queue: 0, stream: 0, untimed: 0, buffer: 200, by_network: {} },
      client_dropped: 0,
      kept_frames: 4_000,
      oldest_seq: 201,
      latest_seq: 4_200,
      has_more: false,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    expect(byId('can-dropped-banner')).not.toBeNull();
    expect(text('can-dropped-banner')).toContain('200');
    expect(byId('can-retention-evicted')).toBeNull();
  });

  it('routes >20k server .canlog replay without inline drop flicker, shows accurate post-20k Latest entries, and falls back without double-fetching', async () => {
    const bigDoc = {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 2500,
      scenario: { file: 'scenarios/long.yaml', name: 'long canlog run', status: 'passed' },
      variables: [],
      steps: [],
      series: [],
      limits: {
        dropped: [],
        can_dropped: [{ network: 'CAN0', dropped: 5_000, untimed_dropped: 0 }],
      },
      can_log: {
        format: 1,
        max_bytes: 67_108_864,
        total_frames: 25_000,
        retained_frames: 25_000,
        dropped_frames: 0,
        untimed_dropped: 0,
        oldest_seq: 1,
        latest_seq: 25_000,
        oldest_ms: 0.1,
        latest_ms: 2500.0,
      },
      // Truncated inline preview stops at frame 20,000 with stale payload 00 and no 0x777 ID
      can_frames: [{ at_ms: 1.0, network: 'CAN0', id: 0x100, extended: false, dlc: 1, data: '00' }],
    };

    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-25k' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-25k').flush(JSON.stringify(bigDoc));
    await settle();

    // While /can/summary is pending, replay stays loading with ZERO false inline drop banner
    expect(byId('can-replay-loading')).not.toBeNull();
    expect(byId('can-dropped-banner')).toBeNull();

    const retention25k = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 1_000_000,
      chunk_count: 10,
      total_frames: 25_000,
      retained_frames: 25_000,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 25_000,
      oldest_at_ns: 100_000,
      latest_at_ns: 2_500_000_000,
      oldest_ms: 0.1,
      latest_ms: 2500.0,
    };
    httpMock.expectOne('api/runs/run-25k/can/summary').flush({
      format: 1,
      retention: retention25k,
      networks: [
        {
          name: 'CAN0',
          total_frames: 25_000,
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
      .expectOne((r) => r.url.startsWith('api/runs/run-25k/can/buckets'))
      .flush({
        retention: retention25k,
        from_ns: 100_000,
        to_ns: 2_500_000_000,
        from_ms: 0.1,
        to_ms: 2500.0,
        buckets: [
          {
            from_ns: 100_000,
            to_ns: 2_500_000_000,
            from_ms: 0.1,
            to_ms: 2500.0,
            count: 25_000,
            first_seq: 1,
            last_seq: 25_000,
          },
        ],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    // Trace-only initial load MUST NOT fetch /can/latest eagerly.
    httpMock.expectNone('api/runs/run-25k/can/latest');
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-25k/can/frames'))
      .flush({
        retention: retention25k,
        networks: ['CAN0'],
        items: [
          {
            seq: 24_999,
            at_ns: 2_499_900_000,
            at_ms: 2499.9,
            network: 'CAN0',
            id: 0x100,
            id_hex: '0x100',
            extended: false,
            dlc: 1,
            data: 'FF',
            rtr: false,
            fd: false,
            j1939: null,
          },
          {
            seq: 25_000,
            at_ns: 2_500_000_000,
            at_ms: 2500.0,
            network: 'CAN0',
            id: 0x777,
            id_hex: '0x777',
            extended: false,
            dlc: 2,
            data: 'BEEF',
            rtr: false,
            fd: false,
            j1939: null,
          },
        ],
        has_more: true,
        scan_limited: false,
        cursor_seq: 24_999,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 10,
        requested_evicted: false,
      });
    await settle();
    httpMock.expectNone('api/runs/run-25k/can/latest');

    expect(byId('can-dropped-banner')).toBeNull();
    expect(byId('can-density-bar')).not.toBeNull();
    expect(text('can-total-frames')).toContain('25000');
    expect(rows().map((r) => r.getAttribute('data-seq'))).toEqual(['24999', '25000']);

    // Switch to Latest view -> lazily fetches /can/latest, shows loading state while in flight,
    // then renders full .canlog /can/latest (including early stalled 0x180 + post-20k 0x100/0x777)!
    byId('view-latest')?.click();
    fixture.detectChanges();
    expect(byId('can-latest-loading')).not.toBeNull();
    expect(text('can-match-count')).not.toContain('0 件の ID');

    httpMock.expectOne('api/runs/run-25k/can/latest').flush({
      retention: retention25k,
      entries: [
        {
          latest: {
            seq: 500,
            at_ns: 50_000_000,
            at_ms: 50.0,
            network: 'CAN0',
            id: 0x180,
            id_hex: '0x180',
            extended: false,
            dlc: 2,
            data: '18F4',
            rtr: false,
            fd: false,
            j1939: null,
          },
          prev_data: '1800',
          count: 251,
          last_interval_ms: 0.2,
          last_at_ms: 50.0,
        },
        {
          latest: {
            seq: 24_999,
            at_ns: 2_499_900_000,
            at_ms: 2499.9,
            network: 'CAN0',
            id: 0x100,
            id_hex: '0x100',
            extended: false,
            dlc: 1,
            data: 'FF',
            rtr: false,
            fd: false,
            j1939: null,
          },
          prev_data: 'FE',
          count: 24_748,
          last_interval_ms: 0.1,
          last_at_ms: 2499.9,
        },
        {
          latest: {
            seq: 25_000,
            at_ns: 2_500_000_000,
            at_ms: 2500.0,
            network: 'CAN0',
            id: 0x777,
            id_hex: '0x777',
            extended: false,
            dlc: 2,
            data: 'BEEF',
            rtr: false,
            fd: false,
            j1939: null,
          },
          prev_data: null,
          count: 1,
          last_interval_ms: null,
          last_at_ms: 2500.0,
        },
      ],
      overflow: 0,
    });
    await settle();
    expect(byId('can-latest-loading')).toBeNull();
    expect(latestRows()).toHaveLength(3);
    expect(latestRows()[0].getAttribute('data-status')).toBe('stale');
    expect(latestRows()[0].textContent).toContain('0x180');
    expect(latestRows()[0].textContent).toContain('18F4');
    expect(latestRows()[1].getAttribute('data-status')).toBe('changed');
    expect(latestRows()[1].textContent).toContain('0x100');
    expect(latestRows()[1].textContent).toContain('24748');
    expect(latestRows()[2].getAttribute('data-status')).toBe('active');
    expect(latestRows()[2].textContent).toContain('0x777');
    expect(latestRows()[2].textContent).toContain('BEEF');

    // Switching away and back to Latest on the same run MUST NOT re-fetch /can/latest.
    byId('view-trace')?.click();
    await settle();
    byId('view-latest')?.click();
    await settle();
    httpMock.expectNone('api/runs/run-25k/can/latest');
    expect(latestRows()).toHaveLength(3);

    // Navigating ?at=25 on the same server replay jumps Trace with pre-focus context without erasing/corrupting Latest (B1),
    // and clearing ?at back to null re-queries the tail!
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-25k', at: '25' }));
    TestBed.tick();
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-25k/can/frames') &&
          r.url.includes('direction=forward') &&
          r.url.includes('from_ms=25') &&
          r.url.includes('limit=250'),
      )
      .flush({
        retention: retention25k,
        networks: ['CAN0'],
        items: [
          {
            seq: 250,
            at_ns: 25_000_000,
            at_ms: 25.0,
            network: 'CAN0',
            id: 0x180,
            id_hex: '0x180',
            extended: false,
            dlc: 2,
            data: '1800',
            rtr: false,
            fd: false,
            j1939: null,
          },
        ],
        has_more: true,
        scan_limited: false,
        cursor_seq: 250,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 10,
        requested_evicted: false,
      });
    await settle();
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-25k/can/frames') &&
          r.url.includes('direction=backward') &&
          r.url.includes('before_seq=250') &&
          r.url.includes('limit=250'),
      )
      .flush({
        retention: retention25k,
        networks: ['CAN0'],
        items: [
          {
            seq: 249,
            at_ns: 24_900_000,
            at_ms: 24.9,
            network: 'CAN0',
            id: 0x180,
            id_hex: '0x180',
            extended: false,
            dlc: 2,
            data: '1700',
            rtr: false,
            fd: false,
            j1939: null,
          },
        ],
        has_more: true,
        scan_limited: false,
        cursor_seq: 249,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 10,
        requested_evicted: false,
      });
    await settle();
    expect(latestRows()).toHaveLength(3);
    expect(latestRows()[1].getAttribute('data-status')).toBe('changed');
    expect(latestRows()[2].textContent).toContain('0x777');
    byId('view-trace')?.click();
    await settle();
    expect(rows().map((r) => r.getAttribute('data-seq'))).toEqual(['249', '250']);

    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-25k' }));
    TestBed.tick();
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-25k/can/frames') && r.url.includes('direction=backward'),
      )
      .flush({
        retention: retention25k,
        networks: ['CAN0'],
        items: [
          {
            seq: 25_000,
            at_ns: 2_500_000_000,
            at_ms: 2500.0,
            network: 'CAN0',
            id: 0x777,
            id_hex: '0x777',
            extended: false,
            dlc: 2,
            data: 'BEEF',
            rtr: false,
            fd: false,
            j1939: null,
          },
        ],
        has_more: true,
        scan_limited: false,
        cursor_seq: 25_000,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 10,
        requested_evicted: false,
      });
    await settle();

    // B4: Missing .canlog sidecar (/can/summary falls back to inline JSON with format=1, chunk_count=0):
    // MUST route to onFallback() using in-memory doc (ZERO 2nd fetch), show can-dropped-banner, ZERO false can-retention-evicted!
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-missing-sidecar' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-missing-sidecar').flush(JSON.stringify(bigDoc));
    await settle();
    httpMock.expectOne('api/runs/run-missing-sidecar/can/summary').flush({
      format: 1,
      retention: {
        available: true,
        recording: false,
        closed: true,
        clean_close: true,
        max_bytes: 67_108_864,
        retained_bytes: 0,
        chunk_count: 0,
        total_frames: 5_001,
        retained_frames: 1,
        dropped_frames: 5_000,
        untimed_dropped: 0,
        oldest_seq: 1,
        latest_seq: 1,
        oldest_at_ns: 1_000_000,
        latest_at_ns: 1_000_000,
        oldest_ms: 1.0,
        latest_ms: 1.0,
      },
      networks: [],
    });
    await settle();
    httpMock.expectNone('api/timeline/run-missing-sidecar');
    expect(byId('can-dropped-banner')).not.toBeNull();
    expect(text('can-dropped-banner')).toContain('5000');
    expect(byId('can-retention-evicted')).toBeNull();

    // Fallback when /can/summary returns 404: reuses already-fetched timeline with ZERO second api/timeline fetch
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-fallback' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-fallback').flush(JSON.stringify(bigDoc));
    await settle();
    httpMock
      .expectOne('api/runs/run-fallback/can/summary')
      .flush(
        { error: { code: 'not-found', message: 'gone' } },
        { status: 404, statusText: 'Not Found' },
      );
    await settle();
    httpMock.expectNone('api/timeline/run-fallback');
    expect(byId('can-dropped-banner')).not.toBeNull();
    expect(text('can-total-frames')).toContain('1');
  });

  it('loads pre-focus and post-focus frames when opening server replay directly with ?at=50', async () => {
    const doc = {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 100,
      scenario: null,
      variables: [],
      steps: [],
      series: [],
      limits: { dropped: [] },
      can_log: {
        format: 1,
        max_bytes: 67_108_864,
        total_frames: 10,
        retained_frames: 10,
        dropped_frames: 0,
        untimed_dropped: 0,
        oldest_seq: 1,
        latest_seq: 10,
        oldest_ms: 10.0,
        latest_ms: 100.0,
      },
      can_frames: [],
    };
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 1_024,
      chunk_count: 1,
      total_frames: 10,
      retained_frames: 10,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 10,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 100_000_000,
      oldest_ms: 10.0,
      latest_ms: 100.0,
    };

    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-focus', at: '50' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-focus').flush(JSON.stringify(doc));
    await settle();

    httpMock.expectOne('api/runs/run-focus/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'J1939_CAN',
          total_frames: 10,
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
      .expectOne((r) => r.url.startsWith('api/runs/run-focus/can/buckets'))
      .flush({
        retention,
        from_ns: 10_000_000,
        to_ns: 100_000_000,
        from_ms: 10.0,
        to_ms: 100.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    // ?at=50 in Trace view MUST NOT fetch /can/latest eagerly.
    httpMock.expectNone('api/runs/run-focus/can/latest');
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-focus/can/frames') &&
          r.url.includes('direction=forward') &&
          r.url.includes('from_ms=50') &&
          r.url.includes('limit=250'),
      )
      .flush({
        retention,
        networks: ['J1939_CAN'],
        items: [
          {
            seq: 5,
            at_ns: 50_000_000,
            at_ms: 50.0,
            network: 'J1939_CAN',
            id: 0x18ff1000,
            id_hex: '0x18FF1000',
            extended: true,
            dlc: 8,
            data: '0102030405060708',
            rtr: false,
            fd: false,
            j1939: null,
          },
          {
            seq: 6,
            at_ns: 60_000_000,
            at_ms: 60.0,
            network: 'J1939_CAN',
            id: 0x18ff1000,
            id_hex: '0x18FF1000',
            extended: true,
            dlc: 8,
            data: '1112131415161718',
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
    await settle();

    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-focus/can/frames') &&
          r.url.includes('direction=backward') &&
          r.url.includes('before_seq=5') &&
          r.url.includes('limit=250'),
      )
      .flush({
        retention,
        networks: ['J1939_CAN'],
        items: [
          {
            seq: 3,
            at_ns: 30_000_000,
            at_ms: 30.0,
            network: 'J1939_CAN',
            id: 0x18ff1000,
            id_hex: '0x18FF1000',
            extended: true,
            dlc: 8,
            data: 'AA00000000000000',
            rtr: false,
            fd: false,
            j1939: null,
          },
          {
            seq: 4,
            at_ns: 40_000_000,
            at_ms: 40.0,
            network: 'J1939_CAN',
            id: 0x18ff1000,
            id_hex: '0x18FF1000',
            extended: true,
            dlc: 8,
            data: 'BB00000000000000',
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
    await settle();

    expect(rows().map((r) => r.getAttribute('data-seq'))).toEqual(['3', '4', '5', '6']);
    const nearest = fixture.nativeElement.querySelector(
      '[data-testid="can-row"][data-focus-nearest="true"]',
    ) as HTMLElement | null;
    expect(nearest?.getAttribute('data-seq')).toBe('5');
    httpMock.expectNone('api/runs/run-focus/can/latest');
  });

  it('fetches /can/latest immediately on direct ?view=latest with loading/error/retry UI and discards stale run responses', async () => {
    const makeDoc = () => ({
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 100,
      scenario: null,
      variables: [],
      steps: [],
      series: [],
      limits: { dropped: [] },
      can_log: {
        format: 1,
        max_bytes: 67_108_864,
        total_frames: 5,
        retained_frames: 5,
        dropped_frames: 0,
        untimed_dropped: 0,
        oldest_seq: 1,
        latest_seq: 5,
        oldest_ms: 10.0,
        latest_ms: 50.0,
      },
      can_frames: [],
    });
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 512,
      chunk_count: 1,
      total_frames: 5,
      retained_frames: 5,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 5,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 50_000_000,
      oldest_ms: 10.0,
      latest_ms: 50.0,
    };

    // 1. Direct open with ?view=latest triggers /can/latest immediately and shows loading state.
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-a', view: 'latest' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-a').flush(JSON.stringify(makeDoc()));
    await settle();
    httpMock.expectOne('api/runs/run-a/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'CAN0',
          total_frames: 5,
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
      .expectOne((r) => r.url.startsWith('api/runs/run-a/can/buckets'))
      .flush({
        retention,
        from_ns: 10_000_000,
        to_ns: 50_000_000,
        from_ms: 10.0,
        to_ms: 50.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-a/can/frames'))
      .flush({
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
      });

    const latestReqA1 = httpMock.expectOne('api/runs/run-a/can/latest');
    fixture.detectChanges();
    expect(byId('can-latest-loading')).not.toBeNull();
    expect(byId('can-latest-error')).toBeNull();
    expect(text('can-match-count')).not.toContain('0 件の ID');

    // 2. Failure surfaces error banner + retry button (no infinite retry loop).
    latestReqA1.flush(
      { error: { code: 'internal', message: 'read failed' } },
      { status: 500, statusText: 'Internal Server Error' },
    );
    await settle();
    expect(byId('can-latest-loading')).toBeNull();
    expect(byId('can-latest-error')).not.toBeNull();
    expect(byId('can-latest-retry')).not.toBeNull();
    httpMock.expectNone('api/runs/run-a/can/latest');

    // Clicking the Retry button re-requests /can/latest.
    byId('can-latest-retry')?.click();
    fixture.detectChanges();
    expect(byId('can-latest-loading')).not.toBeNull();
    httpMock
      .expectOne('api/runs/run-a/can/latest')
      .flush(
        { error: { code: 'internal', message: 'still failing' } },
        { status: 500, statusText: 'Internal Server Error' },
      );
    await settle();
    expect(byId('can-latest-error')).not.toBeNull();

    // 3. Re-opening Latest via tab switch retries after error; switching runs mid-flight discards run-a.
    byId('view-trace')?.click();
    await settle();
    byId('view-latest')?.click();
    fixture.detectChanges();
    expect(byId('can-latest-loading')).not.toBeNull();
    const latestReqA2 = httpMock.expectOne('api/runs/run-a/can/latest');

    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-b', view: 'latest' }));
    TestBed.tick();
    expect(latestReqA2.cancelled).toBe(true);
    httpMock.expectOne('api/timeline/run-b').flush(JSON.stringify(makeDoc()));
    await settle();
    httpMock.expectOne('api/runs/run-b/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'CAN0',
          total_frames: 5,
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
      .expectOne((r) => r.url.startsWith('api/runs/run-b/can/buckets'))
      .flush({
        retention,
        from_ns: 10_000_000,
        to_ns: 50_000_000,
        from_ms: 10.0,
        to_ms: 50.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-b/can/frames'))
      .flush({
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
      });
    httpMock.expectOne('api/runs/run-b/can/latest').flush({
      retention,
      entries: [
        {
          latest: {
            seq: 5,
            at_ns: 50_000_000,
            at_ms: 50.0,
            network: 'CAN0',
            id: 0x333,
            id_hex: '0x333',
            extended: false,
            dlc: 2,
            data: 'CAFE',
            rtr: false,
            fd: false,
            j1939: null,
          },
          prev_data: null,
          count: 5,
          last_interval_ms: 10.0,
          last_at_ms: 50.0,
        },
      ],
      overflow: 0,
    });
    await settle();
    expect(byId('can-latest-loading')).toBeNull();
    expect(byId('can-latest-error')).toBeNull();
    expect(latestRows()).toHaveLength(1);
    expect(latestRows()[0].textContent).toContain('0x333');
    expect(latestRows()[0].textContent).toContain('CAFE');

    // Switching away and back does not re-fetch run-b /can/latest.
    byId('view-trace')?.click();
    await settle();
    byId('view-latest')?.click();
    await settle();
    httpMock.expectNone('api/runs/run-b/can/latest');
  });

  it('toggles watch_can / unwatch_can across live <-> replay via watchManual without leaking DestroyRef callbacks', async () => {
    fake.last().open();
    sendLiveHello('run-toggle', true);
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    const destroyRef = fixture.debugElement.injector.get(DestroyRef);
    const onDestroySpy = vi.spyOn(destroyRef, 'onDestroy');

    for (let i = 1; i <= 5; i++) {
      queryParams$.next(convertToParamMap({ timeline: `api/timeline/r-${i}` }));
      TestBed.tick();
      httpMock.expectOne(`api/timeline/r-${i}`).flush(
        JSON.stringify({
          vehicle_sil_timeline: 2,
          file: 'simulation.yaml',
          recorded_to_ms: 10,
          scenario: null,
          variables: [],
          steps: [],
          series: [],
          limits: { dropped: [] },
        }),
      );
      await settle();
      expect(sentTypes().at(-1)).toBe('unwatch_can');

      queryParams$.next(convertToParamMap({}));
      await settle();
      expect(sentTypes().at(-1)).toBe('watch_can');
    }

    expect(onDestroySpy).not.toHaveBeenCalled();
  });

  it('auto-scrolls the trace viewport to the focused row on initial ?at= and fault/failure jumps in server-backed replay', async () => {
    const total = 120;
    const makeItems = (startSeq: number, endSeq: number) =>
      Array.from({ length: endSeq - startSeq + 1 }, (_, idx) => {
        const seq = startSeq + idx;
        const atMs = (seq - 1) * 10;
        return {
          seq,
          at_ns: atMs * 1_000_000,
          at_ms: atMs,
          network: 'PowertrainCAN',
          id: 0x0cf00400,
          id_hex: '0x0CF00400',
          extended: true,
          dlc: 8,
          data: '1122334455667788',
          rtr: false,
          fd: false,
          j1939: {
            priority: 3,
            pgn: 0xf004,
            pgn_hex: '0xF004',
            sa: 0x00,
            sa_hex: '0x00',
            da: null,
            da_hex: null,
            da_kind: 'none' as const,
            pdu1: false,
          },
        };
      });
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: total * 32,
      chunk_count: 1,
      total_frames: total,
      retained_frames: total,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: total,
      oldest_at_ns: 0,
      latest_at_ns: (total - 1) * 10_000_000,
      oldest_ms: 0,
      latest_ms: (total - 1) * 10,
    };

    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-scroll', at: '900' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-scroll').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'simulation.yaml',
        recorded_to_ms: 1190,
        scenario: {
          name: 'scroll check',
          status: 'failed',
          failed_at_ms: 1190,
        },
        variables: [],
        steps: [
          {
            index: 1,
            kind: 'expect',
            status: 'failed',
            start_ms: 1190,
            at_ms: 1190,
            failed: { at_ms: 1190 },
          },
        ],
        series: [],
        faults: [
          {
            index: 0,
            placement: 'can_bus_simulator',
            network: 'PowertrainCAN',
            participant: 'Engine',
            direction: 'tx',
            requested_start_ms: 600,
            requested_end_ms: 800,
            effective_start_ms: 600,
            effective_end_ms: 800,
            end_reason: 'scheduled_end',
            applied: true,
            matched_controllers: 1,
            drop_counts: { tx_canceled: 10, rx_suppressed: 0 },
          },
        ],
        can_log: {
          format: 1,
          max_bytes: 67_108_864,
          total_frames: total,
          retained_frames: total,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: total,
          oldest_ms: 0,
          latest_ms: (total - 1) * 10,
        },
        can_frames: [],
        limits: { dropped: [] },
      }),
    );
    await settle();

    httpMock.expectOne('api/runs/run-scroll/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'PowertrainCAN',
          total_frames: total,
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
      .expectOne((r) => r.url.startsWith('api/runs/run-scroll/can/buckets'))
      .flush({
        retention,
        from_ns: 0,
        to_ns: 1_190_000_000,
        from_ms: 0,
        to_ms: 1190,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });

    const flushJumpRequests = async () => {
      const forwardReq = httpMock.expectOne((r) => {
        if (!r.url.startsWith('api/runs/run-scroll/can/frames')) return false;
        const params = new URL(r.url, 'http://localhost').searchParams;
        return (params.get('direction') ?? r.params.get('direction')) === 'forward';
      });
      const forwardParams = new URL(forwardReq.request.url, 'http://localhost').searchParams;
      const fromMs = Number(
        forwardParams.get('from_ms') ?? forwardReq.request.params.get('from_ms') ?? '0',
      );
      const startSeq = Math.min(total, Math.max(1, Math.floor(fromMs / 10) + 1));
      forwardReq.flush({
        retention,
        networks: ['PowertrainCAN'],
        items: makeItems(startSeq, total),
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 1,
        requested_evicted: false,
      });
      await settle();
      if (startSeq > 1) {
        const beforeReq = httpMock.expectOne((r) => {
          if (!r.url.startsWith('api/runs/run-scroll/can/frames')) return false;
          const params = new URL(r.url, 'http://localhost').searchParams;
          return (params.get('direction') ?? r.params.get('direction')) === 'backward';
        });
        beforeReq.flush({
          retention,
          networks: ['PowertrainCAN'],
          items: makeItems(1, startSeq - 1),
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
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(20);
        await settle();
      }
    };

    await flushJumpRequests();

    const wrapper = byId('can-table-wrapper')!;
    expect(wrapper).not.toBeNull();
    expect(wrapper.scrollTop).toBeGreaterThan(200);
    expect(text('inspector-time')).toBe('900.000');
    expect(byId('inspector-timeline-actions')).not.toBeNull();
    // Timeline action strip stays positioned above the scrollable inspector body.
    const inspector = byId('can-inspector')!;
    const actionsEl = byId('inspector-timeline-actions')!;
    const bodyEl = inspector.querySelector('.insp-body')!;
    expect(
      actionsEl.compareDocumentPosition(bodyEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Clicking the fault quick-jump chip triggers async server jumpToTime and scrolls to 600 ms.
    const chip = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      '[data-testid="can-fault-chip"]',
    );
    expect(chip).not.toBeNull();
    chip!.click();
    TestBed.tick();
    await flushJumpRequests();
    expect(text('inspector-time')).toBe('600.000');
    expect(byId('can-table-wrapper')!.scrollTop).toBeGreaterThan(200);

    // Clicking the failure jump button scrolls all the way to the very last frame (1190 ms, #120)
    // without stopping short by the sticky header height.
    byId('can-replay-failure-btn')?.click();
    TestBed.tick();
    await flushJumpRequests();
    expect(text('inspector-time')).toBe('1190.000');
    const finalVp = byId('can-table-wrapper')!;
    const finalMaxScroll = Math.max(0, finalVp.scrollHeight - finalVp.clientHeight);
    expect(finalVp.scrollTop).toBeGreaterThanOrEqual(finalMaxScroll - 4);
    const lastRow = finalVp.querySelector<HTMLElement>('[data-testid="can-row"][data-seq="120"]');
    expect(lastRow).not.toBeNull();
    const vpRect = finalVp.getBoundingClientRect();
    const headerRect = finalVp.querySelector('thead')!.getBoundingClientRect();
    const rowRect = lastRow!.getBoundingClientRect();
    expect(rowRect.top).toBeGreaterThanOrEqual(headerRect.bottom - 1);
    expect(rowRect.bottom).toBeLessThanOrEqual(vpRect.bottom + 1);
  });

  it('clears pendingFocusScroll after retry exhaustion so revealing a hidden viewport never yanks later manual scroll', async () => {
    const hostEl = fixture.nativeElement as HTMLElement;
    hostEl.style.display = 'none';
    try {
      const frames = Array.from({ length: 120 }, (_, i) => ({
        at_ms: i * 10,
        network: 'CAN0',
        id: 0x100,
        extended: false,
        dlc: 1,
        data: 'AA',
      }));
      queryParams$.next(convertToParamMap({ timeline: 'api/timeline/hidden-vp', at: '900' }));
      TestBed.tick();
      httpMock.expectOne('api/timeline/hidden-vp').flush(
        JSON.stringify({
          vehicle_sil_timeline: 2,
          file: 'simulation.yaml',
          recorded_to_ms: 1190,
          scenario: null,
          variables: [],
          steps: [],
          series: [],
          can_frames: frames,
          limits: { dropped: [] },
        }),
      );
      await settle();

      // Exhaust all 12 * 16ms retries while hidden (vpSize === 0).
      await vi.advanceTimersByTimeAsync(400);
      await settle();

      // Reveal viewport and simulate a user manual scroll: it must stay where the user scrolled.
      hostEl.style.display = '';
      await settle();
      const vp = byId('can-table-wrapper')!;
      vp.scrollTop = 200;
      vp.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(100);
      await settle();
      expect(vp.scrollTop).toBe(200);
    } finally {
      hostEl.style.display = '';
    }
  });

  it('uses authoritative /can/latest for live ring_log_backed runs (5,000 frames: 1x 0x123 + 4,999x 0x456) and distinguishes ring eviction from the 4,000-frame live window', async () => {
    fake.last().open();
    sendLiveHello('run-live-5k', true);
    // WS stream only delivers the newest 4,000-frame tail (seqs 1001..5000, all 0x456; early 0x123 at seq 1 is outside WS tail!)
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-live-5k',
      networks: ['CAN1'],
      frames: [[5_000, 10.0, 0, 0x456, 0, 4, '45601387']],
      dropped: { total: 1_000, queue: 0, stream: 0, untimed: 0, buffer: 1_000, by_network: {} },
      client_dropped: 0,
      kept_frames: 4_000,
      oldest_seq: 1_001,
      latest_seq: 5_000,
      has_more: false,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    const fullRetention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: true,
      max_bytes: 16_777_216,
      retained_bytes: 120_000,
      chunk_count: 3,
      total_frames: 5_000,
      retained_frames: 5_000,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 5_000,
      oldest_at_ns: 10_000_000,
      latest_at_ns: 10_000_000,
      oldest_ms: 10.0,
      latest_ms: 10.0,
    };
    httpMock.expectOne('api/runs/run-live-5k/can/summary').flush({
      format: 1,
      retention: fullRetention,
      networks: [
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
      ],
    });
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-live-5k/can/buckets'))
      .flush({
        retention: fullRetention,
        from_ns: 10_000_000,
        to_ns: 10_000_000,
        from_ms: 10.0,
        to_ms: 10.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    await settle();

    // Trace view: NO recording ring eviction (`can-retention-evicted` null), while `can-client-evicted`
    // explicitly marks the 1,000 frames as outside the 4,000-frame live display window (`display-window`).
    expect(byId('can-retention-evicted')).toBeNull();
    expect(byId('can-client-evicted')).not.toBeNull();
    expect(byId('can-client-evicted')?.getAttribute('data-eviction-kind')).toBe('display-window');
    expect(text('can-client-evicted')).toContain('1000');
    httpMock.expectNone('api/runs/run-live-5k/can/latest');

    // Switch to Latest view -> fetches authoritative /can/latest from C++ ring (not WS tail!)
    byId('view-latest')!.click();
    TestBed.tick();
    expect(byId('can-latest-loading')).not.toBeNull();
    httpMock.expectOne('api/runs/run-live-5k/can/latest').flush({
      retention: fullRetention,
      entries: [
        {
          latest: {
            seq: 1,
            at_ns: 10_000_000,
            at_ms: 10.0,
            network: 'CAN1',
            id: 0x123,
            id_hex: '0x123',
            extended: false,
            dlc: 4,
            data: '12300001',
            rtr: false,
            fd: false,
            j1939: null,
          },
          prev_data: null,
          prev_dlc: null,
          count: 1,
          last_interval_ms: null,
          last_at_ms: 10.0,
        },
        {
          latest: {
            seq: 5_000,
            at_ns: 10_000_000,
            at_ms: 10.0,
            network: 'CAN1',
            id: 0x456,
            id_hex: '0x456',
            extended: false,
            dlc: 4,
            data: '45601387',
            rtr: false,
            fd: false,
            j1939: null,
          },
          prev_data: '45601386',
          prev_dlc: 4,
          count: 4_999,
          last_interval_ms: 0.0,
          last_at_ms: 10.0,
        },
      ],
      overflow: 12,
    });
    await settle();

    expect(byId('can-latest-loading')).toBeNull();
    expect(byId('can-latest-scope')?.getAttribute('data-scope')).toBe('ring-full');
    expect(byId('can-latest-overflow')).not.toBeNull();
    expect(text('can-latest-overflow')).toContain('12');

    const latestRows = (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
      '[data-testid="can-latest-row"]',
    );
    expect(latestRows.length).toBe(2);
    expect(latestRows[0].textContent).toContain('0x123');
    expect(latestRows[0].querySelector('[data-testid="latest-count"]')?.textContent?.trim()).toBe(
      '1',
    );
    expect(latestRows[1].textContent).toContain('0x456');
    expect(latestRows[1].querySelector('[data-testid="latest-count"]')?.textContent?.trim()).toBe(
      '4999',
    );
  });

  it('refreshes live Trace retention on small-ring eviction, renders prev_dlc DLC changes, and covers ws-tail / client-buffer / inline-timeline / 404 scopes', async () => {
    fake.last().open();
    sendLiveHello('run-evict-trace', true);
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-evict-trace',
      networks: ['CAN1'],
      frames: [[4_500, 45.0, 0, 0x100, 0, 2, 'AABB']],
      dropped: { total: 500, queue: 0, stream: 0, untimed: 0, buffer: 500, by_network: {} },
      client_dropped: 0,
      kept_frames: 4_000,
      oldest_seq: 501,
      latest_seq: 4_500,
      has_more: false,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    // Before /can/summary answers (`serverRetention() === null`), must NOT claim all frames remain retained!
    expect(byId('can-retention-evicted')).toBeNull();
    expect(byId('can-client-evicted')?.getAttribute('data-eviction-kind')).toBe('display-window');
    expect(text('can-client-evicted')).toContain('外れています');
    expect(text('can-client-evicted')).not.toContain('保持されています');

    // Initial summary has dropped_frames=0 -> switches to retained confirmation
    const initialRet = {
      available: true,
      recording: true,
      closed: false,
      clean_close: true,
      max_bytes: 65_536,
      retained_bytes: 60_000,
      chunk_count: 2,
      total_frames: 4_500,
      retained_frames: 4_500,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4_500,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 45_000_000,
      oldest_ms: 1.0,
      latest_ms: 45.0,
    };
    httpMock.expectOne('api/runs/run-evict-trace/can/summary').flush({
      format: 1,
      retention: initialRet,
      networks: [],
    });
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-evict-trace/can/buckets'))
      .flush({
        retention: initialRet,
        from_ns: 1_000_000,
        to_ns: 45_000_000,
        from_ms: 1.0,
        to_ms: 45.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    await settle();
    expect(byId('can-retention-evicted')).toBeNull();
    expect(text('can-client-evicted')).toContain('保持されています');

    // Burst arrives via live `can_frames` while STILL on Trace view: 64 KiB ring evicts 4,500 frames (retained=1,500, total=6,000)
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-evict-trace',
      networks: ['CAN1'],
      frames: [[6_000, 60.0, 0, 0x100, 0, 2, 'CCDD']],
      dropped: { total: 2_000, queue: 0, stream: 0, untimed: 0, buffer: 2_000, by_network: {} },
      client_dropped: 0,
      kept_frames: 4_000,
      oldest_seq: 2_001,
      latest_seq: 6_000,
      has_more: false,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    await vi.advanceTimersByTimeAsync(250);
    await settle();

    const evictedRet = {
      ...initialRet,
      total_frames: 6_000,
      retained_frames: 1_500,
      dropped_frames: 4_500,
      oldest_seq: 4_501,
      latest_seq: 6_000,
      oldest_at_ns: 45_010_000,
      latest_at_ns: 60_000_000,
      oldest_ms: 45.01,
      latest_ms: 60.0,
    };
    httpMock.expectOne('api/runs/run-evict-trace/can/summary').flush({
      format: 1,
      retention: evictedRet,
      networks: [],
    });
    await settle();

    // Trace view now displays recording-ring eviction AND neutral display-window wording!
    expect(byId('can-retention-evicted')?.getAttribute('data-eviction-kind')).toBe(
      'recording-ring',
    );
    expect(text('can-retention-evicted')).toContain('4500');
    expect(byId('can-client-evicted')?.getAttribute('data-eviction-kind')).toBe('display-window');
    expect(text('can-client-evicted')).toContain('外れています');
    expect(text('can-client-evicted')).not.toContain('保持されています');
    expect(text('can-buffered-frames')).toContain('1500');

    // Switch to Latest view -> ring-evicted scope + prev_dlc RTR DLC change highlighted in table & inspector
    byId('view-latest')!.click();
    TestBed.tick();
    httpMock.expectOne('api/runs/run-evict-trace/can/latest').flush({
      retention: evictedRet,
      entries: [
        {
          latest: {
            seq: 6_000,
            at_ns: 60_000_000,
            at_ms: 60.0,
            network: 'CAN1',
            id: 0x321,
            id_hex: '0x321',
            extended: false,
            dlc: 8,
            data: '',
            rtr: true,
            fd: false,
            j1939: null,
          },
          prev_data: '',
          prev_dlc: 4,
          count: 2,
          last_interval_ms: 10.0,
          last_at_ms: 60.0,
        },
      ],
      overflow: 0,
    });
    await settle();
    expect(byId('can-latest-scope')?.getAttribute('data-scope')).toBe('ring-evicted');
    const rtrRow = latestRows()[0];
    expect(rtrRow.getAttribute('data-status')).toBe('changed');
    expect(rtrRow.querySelector('td:nth-child(4) .byte')?.classList.contains('byte-changed')).toBe(
      true,
    );
    rtrRow.click();
    await settle();
    expect(text('inspector-changed-bytes')).toContain('DLC 変化');

    // Non-ring stream (`ring_log_backed=false`) >4,000 client frames -> client-buffer eviction + ws-tail scope
    byId('view-trace')!.click();
    await settle();
    fake.last().close(1006);
    await vi.advanceTimersByTimeAsync(2_000);
    fake.last().open();
    sendLiveHello('run-ws-tail', false);
    const overFrames = Array.from({ length: 4_005 }, (_, i) => [i + 1, i, 0, 0x100, 0, 1, 'AA']);
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-ws-tail',
      networks: ['CAN0'],
      frames: overFrames,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      client_dropped: 0,
      kept_frames: 4_000,
      oldest_seq: 6,
      latest_seq: 4_005,
      has_more: false,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS + 150);
    await settle();
    expect(byId('can-client-evicted')?.getAttribute('data-eviction-kind')).toBe('client-buffer');
    byId('view-latest')!.click();
    await settle();
    expect(byId('can-latest-scope')?.getAttribute('data-scope')).toBe('ws-tail');

    // Inline `.timeline.json` replay -> inline-timeline scope; 404 replay -> scope hidden (null)
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-inline', view: 'latest' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-inline').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'simulation.yaml',
        recorded_to_ms: 20,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_frames: [
          { at_ms: 10, network: 'CAN0', id: 0x100, extended: false, dlc: 1, data: '11' },
        ],
      }),
    );
    await settle();
    expect(byId('can-latest-scope')?.getAttribute('data-scope')).toBe('inline-timeline');

    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-404', view: 'latest' }));
    TestBed.tick();
    httpMock
      .expectOne('api/timeline/run-404')
      .flush(
        { error: { code: 'not-found', message: 'missing' } },
        { status: 404, statusText: 'Not Found' },
      );
    await settle();
    expect(byId('can-replay-error')).not.toBeNull();
    expect(byId('can-latest-scope')).toBeNull();
  });

  it('maintains local/server search parity across multi-page replay, leading zeros, scan_limited, unscanned empty state, and stale responses', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 65_536,
      chunk_count: 10,
      total_frames: 5_000,
      retained_frames: 5_000,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 5_000,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 5_000_000_000,
      oldest_ms: 1.0,
      latest_ms: 5000.0,
    };
    const mkItem = (seq: number, id: number, extended: boolean, data = '1122') => ({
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
      dlc: data.length / 2,
      data,
      rtr: false,
      fd: false,
      j1939: null,
    });

    // Open server-backed replay
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-search-parity' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-search-parity').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'simulation.yaml',
        recorded_to_ms: 5000,
        scenario: { file: 'scenarios/s.yaml', name: 'Search Parity', status: 'passed' },
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: {
          format: 1,
          max_bytes: 67_108_864,
          total_frames: 5_000,
          retained_frames: 5_000,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: 5_000,
          oldest_ms: 1.0,
          latest_ms: 5000.0,
        },
        can_frames: [],
      }),
    );
    await settle();

    httpMock.expectOne('api/runs/run-search-parity/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'CAN0',
          total_frames: 5_000,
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
      .expectOne((r) => r.url.startsWith('api/runs/run-search-parity/can/buckets'))
      .flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 5_000_000_000,
        from_ms: 1.0,
        to_ms: 5000.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    // Initial page 1 (newest) has NO matching 0x123 / 0x01234567 / 0x1F004 frames.
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-search-parity/can/frames'))
      .flush({
        retention,
        networks: ['CAN0'],
        items: [mkItem(4_999, 0x200, false), mkItem(5_000, 0x18fef100, true)],
        has_more: true,
        scan_limited: false,
        cursor_seq: 4_501,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 10,
        requested_evicted: false,
      });
    await settle();

    // 1. Raw mode, Format=All, search "123": pushes down can_id_prefix=123 (never can_id=291),
    // returning both STD 0x123 & EXT 0x01234567 / 0x00123456 in a single server query!
    const idInput = byId('filter-can-id') as HTMLInputElement;
    idInput.value = '123';
    idInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    // During debounce pending window, must NOT falsely display can-filtered-empty.
    expect(byId('can-filtered-empty')).toBeNull();
    expect(byId('can-query-loading')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(200);
    await settle();

    const p1 = httpMock.expectOne((r) => r.url.startsWith('api/runs/run-search-parity/can/frames'));
    expect(p1.request.url).not.toContain('can_id=');
    expect(p1.request.url).toContain('can_id_prefix=123');
    p1.flush({
      retention,
      networks: ['CAN0'],
      items: [
        mkItem(100, 0x123, false),
        mkItem(101, 0x01234567, true),
        mkItem(102, 0x00123456, true),
      ],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 2,
      requested_evicted: false,
    });
    for (const bReq of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-search-parity/can/buckets'),
    )) {
      if (!bReq.cancelled) {
        expect(bReq.request.url).toContain('can_id_prefix=123');
        bReq.flush({
          retention,
          from_ns: 1_000_000,
          to_ns: 5_000_000_000,
          from_ms: 1.0,
          to_ms: 5000.0,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();
    expect(rows().map((r) => r.querySelector('td.id')?.textContent?.trim())).toEqual([
      '0x123',
      '0x01234567',
      '0x00123456',
    ]);

    // 2. Leading zeros "0123" (Format=All): pushes down can_id_prefix=0123, matches STD 0x123 & EXT 0x01234567, NOT EXT 0x00123456.
    idInput.value = '0123';
    idInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    const lzReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-search-parity/can/frames'),
    );
    expect(lzReq.request.url).not.toContain('can_id=');
    expect(lzReq.request.url).toContain('can_id_prefix=0123');
    lzReq.flush({
      retention,
      networks: ['CAN0'],
      items: [
        mkItem(100, 0x123, false),
        mkItem(101, 0x01234567, true),
        mkItem(102, 0x00123456, true),
      ],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
    });
    for (const bReq of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-search-parity/can/buckets'),
    )) {
      if (!bReq.cancelled) {
        bReq.flush({
          retention,
          from_ns: 1_000_000,
          to_ns: 5_000_000_000,
          from_ms: 1.0,
          to_ms: 5000.0,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();
    expect(rows().map((r) => r.querySelector('td.id')?.textContent?.trim())).toEqual([
      '0x123',
      '0x01234567',
    ]);

    // 3. Stale/delayed response after search criteria changes: request for "00123" stays pending,
    // user changes to "456", old request is cancelled and new results win.
    idInput.value = '00123';
    idInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    const staleReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-search-parity/can/frames'),
    );

    idInput.value = '456';
    idInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(staleReq.cancelled).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    const freshReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-search-parity/can/frames'),
    );
    freshReq.flush({
      retention,
      networks: ['CAN0'],
      items: [mkItem(103, 0x456, false)],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 1,
      requested_evicted: false,
    });
    for (const bReq of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-search-parity/can/buckets'),
    )) {
      if (!bReq.cancelled) {
        bReq.flush({
          retention,
          from_ns: 1_000_000,
          to_ns: 5_000_000_000,
          from_ms: 1.0,
          to_ms: 5000.0,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();
    expect(rows().map((r) => r.querySelector('td.id')?.textContent?.trim())).toEqual(['0x456']);

    // 4. J1939 mode, PGN "1F00": sends pgn_prefix=1F00 to /can/j1939/messages (post-reconstruction), handles scan_limited composite cursor!
    byId('clear-filters')!.click();
    byId('mode-j1939')!.click();
    await settle();
    const initialJ1939Req = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-search-parity/can/j1939/messages') &&
        !r.url.includes('pgn_prefix='),
    );
    const pgnInput = byId('filter-j1939-pgn') as HTMLInputElement;
    pgnInput.value = '1F00';
    pgnInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(initialJ1939Req.cancelled).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-search-parity/can/buckets') &&
          r.url.includes('extended=true') &&
          !r.url.includes('pgn='),
      )
      .flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 5_000_000_000,
        from_ms: 1.0,
        to_ms: 5000.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });

    const j1939Hop1 = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-search-parity/can/j1939/messages') &&
        r.url.includes('pgn_prefix=1F00') &&
        !r.url.includes('before_seq='),
    );
    j1939Hop1.flush({
      retention,
      networks: ['CAN0'],
      items: [],
      has_more: true,
      scan_limited: true,
      cursor_at_ns: 500_000_000,
      cursor_seq: 500,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 10,
      requested_evicted: false,
      skipped_non_j1939_frames: 0,
    });
    await settle();

    const j1939Hop2 = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-search-parity/can/j1939/messages') &&
        r.url.includes('pgn_prefix=1F00') &&
        r.url.includes('before_at_ns=500000000') &&
        r.url.includes('before_seq=500'),
    );
    j1939Hop2.flush({
      retention,
      networks: ['CAN0'],
      items: [
        {
          seq: 200,
          first_seq: 200,
          last_seq: 200,
          at_ns: 200_000_000,
          at_ms: 200,
          started_at_ns: 200_000_000,
          started_at_ms: 200,
          ack_at_ns: null,
          ack_at_ms: null,
          network: 'CAN0',
          transport: 'single',
          status: 'complete',
          abort_reason: 0,
          priority: 3,
          pgn: 0x1f004,
          pgn_hex: '0x1F004',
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
      total_chunks_in_range: 10,
      requested_evicted: false,
      skipped_non_j1939_frames: 0,
    });
    await settle();

    expect(byId('can-unscanned-empty')).toBeNull();
    expect(byId('can-filtered-empty')).toBeNull();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].querySelector('td.id')?.textContent).toContain('0x1F004');
  });

  it('hides stale paging controls, avoids unfiltered bucket reloads, disables paging during debounce, and shows full recording total on unsatisfiable server replay queries', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 65_536,
      chunk_count: 10,
      total_frames: 1_200,
      retained_frames: 1_200,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 1_200,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 1_200_000_000,
      oldest_ms: 1.0,
      latest_ms: 1200.0,
    };
    const mkItem = (seq: number, id: number, extended: boolean) => ({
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

    // Open server replay at ?at=600 so both hasOlder and hasNewer are true.
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-unsat', at: '600' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-unsat').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'simulation.yaml',
        recorded_to_ms: 1200,
        scenario: { file: 'scenarios/s.yaml', name: 'Unsat Test', status: 'passed' },
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: {
          format: 1,
          max_bytes: 67_108_864,
          total_frames: 1_200,
          retained_frames: 1_200,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: 1_200,
          oldest_ms: 1.0,
          latest_ms: 1200.0,
        },
        can_frames: [],
      }),
    );
    await settle();
    httpMock.expectOne('api/runs/run-unsat/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'CAN0',
          total_frames: 1_200,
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
      .expectOne((r) => r.url.startsWith('api/runs/run-unsat/can/buckets'))
      .flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 1_200_000_000,
        from_ms: 1.0,
        to_ms: 1200.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-unsat/can/frames') && r.url.includes('direction=forward'),
      )
      .flush({
        retention,
        networks: ['CAN0'],
        items: [mkItem(600, 0x01234567, true), mkItem(601, 0x200, false)],
        has_more: true,
        scan_limited: false,
        cursor_seq: 601,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 3,
        requested_evicted: false,
      });
    await settle();
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-unsat/can/frames') && r.url.includes('direction=backward'),
      )
      .flush({
        retention,
        networks: ['CAN0'],
        items: [mkItem(599, 0x123, false)],
        has_more: true,
        scan_limited: false,
        cursor_seq: 599,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 3,
        requested_evicted: false,
      });
    await settle();
    expect(byId('can-load-earlier')).not.toBeNull();
    expect(byId('can-load-newer')).not.toBeNull();

    // 1. Exact 8-digit filter "01234567" -> fetches filtered frames + filtered buckets (can_id=19088743).
    const idInput = byId('filter-can-id') as HTMLInputElement;
    idInput.value = '01234567';
    idInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    // During debounce in server replay, BOTH paging buttons must be disabled!
    expect((byId('can-load-earlier') as HTMLButtonElement).disabled).toBe(true);
    expect((byId('can-load-newer') as HTMLButtonElement).disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(200);
    await settle();
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-unsat/can/frames') &&
          r.url.includes('can_id=19088743') &&
          r.url.includes('from_ms=600'),
      )
      .flush({
        retention,
        networks: ['CAN0'],
        items: [mkItem(600, 0x01234567, true)],
        has_more: true,
        scan_limited: false,
        cursor_seq: 600,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 3,
        requested_evicted: false,
      });
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-unsat/can/buckets') && r.url.includes('can_id=19088743'),
      )
      .flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 1_200_000_000,
        from_ms: 1.0,
        to_ms: 1200.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    await settle();
    // F-3: jumpToTime(600) also fetches contextBefore frames before seq=600
    httpMock
      .expectOne(
        (r) =>
          r.url.startsWith('api/runs/run-unsat/can/frames') &&
          r.url.includes('can_id=19088743') &&
          r.url.includes('direction=backward'),
      )
      .flush({
        retention,
        networks: ['CAN0'],
        items: [mkItem(599, 0x01234567, true)],
        has_more: true,
        scan_limited: false,
        cursor_seq: 599,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 3,
        requested_evicted: false,
      });
    await settle();

    // 2. Extend to 9-digit unsatisfiable "012345678":
    //    - Must NOT fire unfiltered /can/buckets or /can/frames
    //    - Must hide can-load-earlier & can-load-newer
    //    - Must display full recording total (1200 件中 0 件), NOT stale subset count (1 件中 0 件)!
    idInput.value = '012345678';
    idInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(300);
    await settle();
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-unsat/can/buckets'));
    httpMock.expectNone((r) => r.url.startsWith('api/runs/run-unsat/can/frames'));
    expect(byId('can-load-earlier')).toBeNull();
    expect(byId('can-load-newer')).toBeNull();
    expect(byId('can-unscanned-empty')).toBeNull();
    expect(text('can-filtered-empty')).toContain('1200 件中 0 件');
    expect(text('can-match-count')).toContain('1200 件中 0 件');

    // 3. Clearing filter back to "" must refresh unfiltered /can/buckets and /can/frames!
    byId('clear-filters')!.click();
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    httpMock
      .expectOne(
        (r) => r.url.startsWith('api/runs/run-unsat/can/frames') && !r.url.includes('can_id='),
      )
      .flush({
        retention,
        networks: ['CAN0'],
        items: [mkItem(1_200, 0x200, false)],
        has_more: true,
        scan_limited: false,
        cursor_seq: 1_200,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 3,
        requested_evicted: false,
      });
    httpMock
      .expectOne(
        (r) => r.url.startsWith('api/runs/run-unsat/can/buckets') && !r.url.includes('can_id='),
      )
      .flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 1_200_000_000,
        from_ms: 1.0,
        to_ms: 1200.0,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    await settle();
  });
});
