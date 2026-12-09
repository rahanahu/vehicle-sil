import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { DOCUMENT, DestroyRef, ErrorHandler, inject } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import {
  BATCH_MS,
  CAN_FLAG_EXTENDED,
  CanSummary,
  createFront,
  createLazyCanFrame,
  decodeJ1939Id,
} from '@vehicle-sil/gui-client';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { AuthToken } from '../core/auth/auth-token';
import { GUI_FRONT, SOCKET_FACTORY, httpClientTransport } from '../core/session/gui-client';
import {
  CAN_TRACE_ROW_PX,
  CanPage,
  CanSearchCriteria,
  DEFAULT_RENDER_WINDOW,
  LIVE_UPDATE_THROTTLE_MS,
  buildCanJ1939QueryPlan,
  buildCanServerQueryPlan,
  formatDeltaMs,
  formatIntervalMs,
  matchesJ1939Pgn,
  matchesRawCanId,
} from './can-page';

describe('CanPage', () => {
  let fake: FakeWebSockets;
  let fixture: ComponentFixture<CanPage>;

  beforeEach(async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    await TestBed.configureTestingModule({
      imports: [CanPage],
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CanPage);
    TestBed.tick();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
  };

  const advance = async (ms = BATCH_MS) => {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  };

  const el = () => fixture.nativeElement as HTMLElement;
  const byId = (testId: string) => el().querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const text = (testId: string) => byId(testId)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const rows = () => [...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-row"]')];
  const latestRows = () => [
    ...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-latest-row"]'),
  ];
  let nextStreamSeq = 10;
  let nextEventSeq = 10;

  function sendLauncherTime(simMs: number, runId = 'run-1') {
    fake.last().send({
      type: 'event',
      stream_seq: ++nextStreamSeq,
      run_id: runId,
      event: {
        event: 'time',
        seq: ++nextEventSeq,
        t_ms: simMs,
        sim_ms: simMs,
        actual_speed: 1,
        late_steps: 0,
        max_late_ms: 0,
        slipped_ms: 0,
        late_ms: 0,
      },
    });
  }

  function sendLauncherState(paused: boolean, pausedAtMs: number | null = null, runId = 'run-1') {
    fake.last().send({
      type: 'event',
      stream_seq: ++nextStreamSeq,
      run_id: runId,
      event: {
        event: 'state',
        seq: ++nextEventSeq,
        t_ms: pausedAtMs ?? 0,
        rev: nextEventSeq,
        phase: 'running',
        paused,
        paused_at_ms: pausedAtMs,
        holding: false,
        speed: 'max',
        allowed: {},
      },
    });
  }

  async function switchToLatestView() {
    byId('view-latest')?.click();
    await settle();
  }

  function sentMessages(): Record<string, unknown>[] {
    return fake
      .last()
      .sent.map((raw) =>
        typeof raw === 'string'
          ? (JSON.parse(raw) as Record<string, unknown>)
          : (raw as Record<string, unknown>),
      );
  }

  function baseCanSummary(extra: Partial<CanSummary> = {}): CanSummary {
    return {
      state: 'recording',
      reason: null,
      networks: ['CAN_A', 'CAN_B'],
      total_frames: 0,
      kept_frames: 0,
      oldest_seq: null,
      latest_seq: 0,
      dropped: {
        total: 0,
        queue: 0,
        stream: 0,
        untimed: 0,
        buffer: 0,
        by_network: {},
      },
      ...extra,
    };
  }

  function sendHello(
    can: CanSummary | null,
    runId: string | null = 'run-1',
    sessionState?: 'running' | 'ended',
  ) {
    const ok = { ok: true, reason: null, message: null, caution: null };
    const effectiveState = sessionState ?? (can?.state === 'ended' ? 'ended' : 'running');
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session:
        runId === null
          ? null
          : {
              id: runId,
              run_t0_ms: 0,
              file: 'simulation.yaml',
              speed: 'max',
              state: effectiveState,
              phase: effectiveState,
              stop: 'none',
              last_seq: 1,
              last_t_ms: 0,
              time: null,
              last_command: null,
              launcher_state: null,
              allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
              timeline_url: null,
              intent: { record_can: can?.state !== 'off' },
              check: null,
              participants: [],
              findings: [],
              result: null,
              launcher: {
                mode: 'cold',
                pid: 1,
                running: effectiveState !== 'ended',
                process_alive: effectiveState !== 'ended',
                exit_code: null,
                signal: null,
                silent_s: null,
              },
              log: {},
              problems: [],
              problems_omitted: 0,
              scenario: null,
              can,
            },
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: runId, last_seq: 1 });
  }

  function sendFrames(
    frames: [number, number | null, number, number, number, number, string][],
    options: {
      runId?: string;
      networks?: string[];
      clientDropped?: number;
      dropped?: CanSummary['dropped'];
    } = {},
  ) {
    const latestSeq = frames.at(-1)?.[0] ?? 0;
    fake.last().send({
      type: 'can_frames',
      run_id: options.runId ?? 'run-1',
      networks: options.networks ?? ['CAN_A', 'CAN_B'],
      frames,
      latest_seq: latestSeq,
      client_dropped: options.clientDropped ?? 0,
      has_more: false,
      dropped: options.dropped ?? {
        total: 0,
        queue: 0,
        stream: 0,
        untimed: 0,
        buffer: 0,
        by_network: {},
      },
    });
  }

  it('sends watch_can on mount and unwatch_can when destroyed', async () => {
    fake.last().open();
    sendHello(baseCanSummary({ state: 'waiting' }));
    await advance();

    const typesBefore = sentMessages().map((m) => m['type']);
    expect(typesBefore).toContain('watch_can');
    expect(typesBefore).not.toContain('unwatch_can');

    fixture.destroy();
    const typesAfter = sentMessages().map((m) => m['type']);
    expect(typesAfter).toContain('unwatch_can');
  });

  it('renders distinct visibility banners for unattached, not-recording reasons, waiting, and ended', async () => {
    fake.last().open();
    sendHello(null, null);
    await advance();
    expect(byId('can-banner-unattached')).not.toBeNull();
    expect(text('can-visibility-badge')).toBe('未接続');
    expect(text('can-banner-unattached')).toContain('詳細オプション');
    expect(text('can-banner-unattached')).toContain('仮想時刻付き CAN フレームを記録');
    expect(byId('can-enable-recording-cta')?.getAttribute('href')).toBe('/?recordCan=1');

    // not-recording: not-requested (running -> shows next-run CTA so user can enable CAN recording for next run)
    sendHello(baseCanSummary({ state: 'off', reason: 'not-requested', networks: [] }), 'run-off-1');
    await advance();
    expect(byId('can-banner-not-recording')?.getAttribute('data-reason')).toBe('not-requested');
    expect(text('can-banner-not-recording')).toContain('詳細オプション');
    expect(text('can-banner-not-recording')).toContain('仮想時刻付き CAN フレームを記録');
    expect(byId('can-enable-recording-cta')?.getAttribute('href')).toBe('/?recordCan=1');
    expect(text('can-enable-recording-cta')).toContain('次回実行向けに');

    // not-recording: not-requested when ended -> shows standard CTA wording
    sendHello(
      baseCanSummary({ state: 'off', reason: 'not-requested', networks: [] }),
      'run-off-ended',
      'ended',
    );
    await advance();
    expect(byId('can-enable-recording-cta')?.getAttribute('href')).toBe('/?recordCan=1');
    expect(text('can-enable-recording-cta')).toBe('CAN 録画を有効にして実行画面へ');

    // not-recording: no-can-networks (CTA hidden)
    sendHello(
      baseCanSummary({ state: 'off', reason: 'no-can-networks', networks: [] }),
      'run-off-2',
    );
    await advance();
    expect(text('can-banner-not-recording')).toContain('CAN ネットワークが定義されていません');
    expect(byId('can-enable-recording-cta')).toBeNull();

    // not-recording: unsupported (CTA hidden)
    sendHello(baseCanSummary({ state: 'off', reason: 'unsupported', networks: [] }), 'run-off-3');
    await advance();
    expect(text('can-banner-not-recording')).toContain('対応していません');
    expect(byId('can-enable-recording-cta')).toBeNull();

    // waiting -> shows observation note too
    sendHello(baseCanSummary({ state: 'waiting' }), 'run-wait');
    await advance();
    expect(byId('can-banner-waiting')).not.toBeNull();
    expect(byId('can-observation-note')).not.toBeNull();

    // ended
    fake.last().send({
      type: 'can_status',
      stream_seq: 3,
      run_id: 'run-wait',
      can: baseCanSummary({ state: 'ended', total_frames: 2 }),
    });
    await advance();
    expect(byId('can-banner-ended')).not.toBeNull();
    expect(text('can-visibility-badge')).toBe('実行終了');
  });

  it('renders Raw CAN columns by default, supports filters, and shows filtered-empty state with Clear', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    sendFrames([
      [1, 0.0, 0, 0x123, 0, 4, '11223344'],
      [2, 5.5, 1, 0x0cf00400, 1 | 4, 8, '0000001027000000'], // EXT + FD
      [3, 10.0, 0, 0x456, 2, 0, ''], // STD + RTR
    ]);
    await advance();

    expect(byId('can-trace-table')?.getAttribute('data-mode')).toBe('raw');
    expect(rows()).toHaveLength(3);
    expect(rows()[0].textContent).toContain('0x123');
    expect(rows()[0].textContent).toContain('STD');
    expect(rows()[1].textContent).toContain('0x0CF00400');
    expect(rows()[1].textContent).toContain('EXT');
    expect(rows()[1].textContent).toContain('FD');
    expect(rows()[1].textContent).toContain('+5.500');
    expect(rows()[2].textContent).toContain('RTR');

    // Filter by CAN ID prefix
    const idInput = byId('filter-can-id') as HTMLInputElement;
    idInput.value = '0x0CF0';
    idInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('0x0CF00400');

    // Filter to 0 matches -> shows "3 件中 0 件" + Clear filters button
    idInput.value = '0x7FF';
    idInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(rows()).toHaveLength(0);
    expect(text('can-filtered-empty')).toContain('3 件中 0 件');

    byId('can-filtered-clear')?.click();
    await settle();
    expect(rows()).toHaveLength(3);
  });

  it('switches to explicit J1939 mode, counts excluded STD frames, and filters Specific vs Global vs PDU2', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    sendFrames([
      // 11-bit STD frame (excluded in J1939 mode)
      [1, 0.0, 0, 0x123, 0, 4, 'AABBCCDD'],
      // PDU2 (PF=0xF0 >= 240): PGN=0xF004, SA=0x00, DA=null (none)
      [2, 5.0, 0, 0x0cf00400, 1, 8, '0102030405060708'],
      // PDU1 Global (PF=0xEA < 240, PS=0xFF): PGN=0xEA00, SA=0x17, DA=0xFF (global)
      [3, 10.0, 0, 0x18eaff17, 1, 3, '04F000'],
      // PDU1 Specific #1 (PF=0xEF, PS=0x21): PGN=0xEF00, SA=0x00, DA=0x21
      [4, 15.0, 1, 0x18ef2100, 1, 2, 'DE01'],
      // PDU1 Specific #2 (PF=0xEF, PS=0x33): same PGN=0xEF00, SA=0x00, DA=0x33
      [5, 20.0, 1, 0x18ef3300, 1, 2, 'DE02'],
    ]);
    await advance();

    // Switch to J1939 mode
    byId('mode-j1939')?.click();
    TestBed.tick();

    expect(byId('can-trace-table')?.getAttribute('data-mode')).toBe('j1939');
    expect(text('can-j1939-excluded')).toContain('11-bit 標準フレーム 1 件');
    expect(rows()).toHaveLength(4);
    expect(rows()[0].querySelector('[data-da-kind="none"]')?.textContent?.trim()).toBe('—');
    expect(rows()[1].querySelector('[data-da-kind="global"]')?.textContent?.trim()).toBe('0xFF');
    expect(rows()[2].querySelector('[data-da-kind="specific"]')?.textContent?.trim()).toBe('0x21');
    expect(rows()[3].querySelector('[data-da-kind="specific"]')?.textContent?.trim()).toBe('0x33');

    const comp = fixture.componentInstance as unknown as {
      j1939DestMode: { set(v: 'all' | 'specific' | 'global' | 'none'): void };
      j1939DestAddr: { set(v: string): void };
      j1939PgnFilter: { set(v: string): void };
    };

    // Global (0xFF) -> matches ONLY PDU1 Global, NOT PDU2
    comp.j1939DestMode.set('global');
    TestBed.tick();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].getAttribute('data-seq')).toBe('3');

    // None (PDU2) -> matches ONLY PDU2
    comp.j1939DestMode.set('none');
    TestBed.tick();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].getAttribute('data-seq')).toBe('2');

    // Specific (0x00..0xFE) with same PGN 0xEF00 and specific Dest 0x33
    comp.j1939PgnFilter.set('0xEF00');
    comp.j1939DestMode.set('specific');
    comp.j1939DestAddr.set('0x33');
    TestBed.tick();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].getAttribute('data-seq')).toBe('5');
  });

  it('pauses UI follow without stopping recording, counts new frames, and preserves inspector across buffer clear', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    sendFrames([
      [1, 0.0, 0, 0x123, 0, 2, 'AA01'],
      [2, 5.0, 0, 0x0cf00400, 1, 4, '11223344'],
    ]);
    await advance();
    expect(rows()).toHaveLength(2);

    // Select row #2 to open inspector
    rows()[1].click();
    TestBed.tick();
    expect(byId('can-inspector')).not.toBeNull();
    expect(text('inspector-raw-id')).toContain('0x0CF00400');
    expect(text('inspector-pgn')).toContain('0xF004');

    // Pause follow (UI only)
    byId('can-pause-follow')?.click();
    TestBed.tick();
    expect(byId('can-paused-banner')).not.toBeNull();
    expect(sentMessages().map((m) => m['type'])).not.toContain('unwatch_can');

    // New frames arrive while paused -> table stays frozen at 2 rows, badge shows +2
    sendFrames([
      [3, 10.0, 0, 0x124, 0, 2, 'BB01'],
      [4, 15.0, 0, 0x125, 0, 2, 'CC01'],
    ]);
    await advance();
    expect(rows()).toHaveLength(2);
    expect(text('can-paused-badge')).toContain('+2');

    // Resume follow -> all 4 frames appear
    byId('can-resume-follow')?.click();
    TestBed.tick();
    expect(byId('can-paused-banner')).toBeNull();
    expect(rows()).toHaveLength(4);

    // Clear buffer -> inspector still holds snapshotted frame #2
    byId('can-clear')?.click();
    TestBed.tick();
    expect(rows()).toHaveLength(0);
    expect(byId('can-inspector')).not.toBeNull();
    expect(text('inspector-raw-id')).toContain('0x0CF00400');
  });

  it('displays exact drop breakdown banner whenever server or client drops occur', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    sendFrames([[1, 0.0, 0, 0x123, 0, 1, '01']], {
      clientDropped: 4,
      dropped: {
        // Canonical protocol v5: dropped.total = queue + stream + buffer (+ gap), excluding untimed
        total: 9,
        queue: 3,
        stream: 2,
        untimed: 1,
        buffer: 4,
        by_network: {},
      },
    });
    await advance();

    expect(byId('can-dropped-banner')).not.toBeNull();
    expect(text('can-dropped-banner')).toContain('14');
    expect(
      byId('can-dropped-breakdown')?.querySelector('[data-drop-kind="queue"]')?.textContent,
    ).toContain('3');
    expect(
      byId('can-dropped-breakdown')?.querySelector('[data-drop-kind="stream"]')?.textContent,
    ).toContain('2');
    expect(
      byId('can-dropped-breakdown')?.querySelector('[data-drop-kind="untimed"]')?.textContent,
    ).toContain('1');
    expect(
      byId('can-dropped-breakdown')?.querySelector('[data-drop-kind="buffer"]')?.textContent,
    ).toContain('4');
    expect(
      byId('can-dropped-breakdown')?.querySelector('[data-drop-kind="client"]')?.textContent,
    ).toContain('4');
  });

  it('virtualizes trace rows with bounded DOM count and lets user expand renderWindow', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    const count = DEFAULT_RENDER_WINDOW + 50;
    const batch: [number, number, number, number, number, number, string][] = [];
    for (let i = 1; i <= count; i++) {
      batch.push([i, i * 1.0, 0, 0x100 + (i % 16), 0, 1, 'AA']);
    }
    sendFrames(batch);
    await advance();

    const comp = fixture.componentInstance as unknown as {
      renderedFrames(): readonly { seq: number }[];
    };
    expect(comp.renderedFrames()).toHaveLength(DEFAULT_RENDER_WINDOW);
    expect(comp.renderedFrames()[0].seq).toBe(51);
    expect(comp.renderedFrames().at(-1)?.seq).toBe(count);
    expect(byId('can-window-controls')).not.toBeNull();
    // Virtual scroll keeps DOM rows strictly bounded far below DEFAULT_RENDER_WINDOW (300)
    expect(rows().length).toBeGreaterThan(0);
    expect(rows().length).toBeLessThan(100);

    byId('can-load-earlier')?.click();
    TestBed.tick();
    expect(comp.renderedFrames()).toHaveLength(count);
    expect(comp.renderedFrames()[0].seq).toBe(1);
    expect(byId('can-window-controls')).toBeNull();
    expect(byId('can-reset-window')).not.toBeNull();
    expect(rows().length).toBeGreaterThan(0);
    expect(rows().length).toBeLessThan(100);
  });

  it('keeps DOM row count bounded even with 1,200 frames in the virtual scroll viewport', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    const total = 1_200;
    const batch: [number, number, number, number, number, number, string][] = [];
    for (let i = 1; i <= total; i++) {
      batch.push([i, i * 0.5, 0, 0x18ef2100, 1, 8, '0102030405060708']);
    }
    sendFrames(batch);
    await advance();

    // Expand render window so all 1,200 frames sit in the virtual scroll viewport
    byId('can-load-earlier')?.click();
    TestBed.tick();
    byId('can-load-earlier')?.click();
    TestBed.tick();

    const comp = fixture.componentInstance as unknown as {
      renderedFrames(): readonly { seq: number }[];
    };
    expect(comp.renderedFrames()).toHaveLength(total);
    expect(rows().length).toBeGreaterThan(0);
    expect(rows().length).toBeLessThan(80);
    expect(CAN_TRACE_ROW_PX).toBe(28);
  });

  it('shows connecting banner while connecting instead of unattached and formats negative deltaMs cleanly', async () => {
    // Before socket opens, connectionState is 'connecting'
    expect(byId('can-banner-connecting')).not.toBeNull();
    expect(byId('can-banner-unattached')).toBeNull();

    fake.last().open();
    sendHello(null, null);
    await advance();
    expect(byId('can-banner-connecting')).toBeNull();
    expect(byId('can-banner-unattached')).not.toBeNull();

    expect(formatDeltaMs(null)).toBe('—');
    expect(formatDeltaMs(0)).toBe('+0.000');
    expect(formatDeltaMs(1.5)).toBe('+1.500');
    expect(formatDeltaMs(-1.5)).toBe('-1.500');
    expect(formatIntervalMs(null)).toBe('—');
    expect(formatIntervalMs(12.5)).toBe('12.500');
  });

  it('aggregates fixed rows in Latest Values view across dual buses, highlights changed bytes on one bus only, and populates inspector metadata', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    sendFrames([
      [1, 10.0, 0, 0x123, 0, 4, '11223344'],
      [2, 12.0, 1, 0x123, 0, 4, '11223344'],
      [3, 30.0, 0, 0x123, 0, 4, '11FF33EE'], // CAN_A bytes 1 & 3 changed; interval 20 ms
      [4, 32.0, 1, 0x123, 0, 4, '11223344'], // CAN_B unchanged; interval 20 ms
    ]);
    await advance();

    await switchToLatestView();
    expect(byId('can-latest-table')?.getAttribute('data-mode')).toBe('raw');
    expect(byId('can-latest-table')?.getAttribute('data-view')).toBe('latest');

    const rowsNow = latestRows();
    expect(rowsNow).toHaveLength(2);
    // Fixed first-seen insertion order: CAN_A first, CAN_B second
    expect(rowsNow[0].textContent).toContain('CAN_A');
    expect(rowsNow[0].textContent).toContain('0x123');
    expect(rowsNow[1].textContent).toContain('CAN_B');
    expect(rowsNow[1].textContent).toContain('0x123');

    // CAN_A row: bytes 1 (FF) and 3 (EE) highlighted; count=2; interval=20.000; status=changed
    const canAChanged = [
      ...rowsNow[0].querySelectorAll<HTMLElement>('[data-testid="latest-data"] .byte-changed'),
    ].map((s) => s.textContent?.trim());
    expect(canAChanged).toEqual(['FF', 'EE']);
    expect(rowsNow[0].querySelector('[data-testid="latest-count"]')?.textContent?.trim()).toBe('2');
    expect(rowsNow[0].querySelector('[data-testid="latest-interval"]')?.textContent?.trim()).toBe(
      '20.000',
    );
    expect(rowsNow[0].querySelector('[data-testid="latest-time"]')?.textContent?.trim()).toBe(
      '30.000',
    );
    expect(
      rowsNow[0].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('changed');

    // CAN_B row: 0 changed bytes; count=2; interval=20.000; status=active
    expect(rowsNow[1].querySelectorAll('[data-testid="latest-data"] .byte-changed')).toHaveLength(
      0,
    );
    expect(
      rowsNow[1].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('active');

    // Clicking CAN_A row opens Frame Inspector with snapshotted frame + Latest metadata
    rowsNow[0].click();
    TestBed.tick();
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('inspector-latest-meta')).not.toBeNull();
    expect(text('inspector-bus')).toBe('CAN_A');
    expect(text('inspector-prev-data')).toBe('11 22 33 44');
    expect(text('inspector-changed-bytes')).toContain('2');
    expect(text('inspector-count')).toBe('2');
    expect(text('inspector-interval')).toBe('20.000');

    // Buffer clear keeps snapshotted inspector & metadata intact
    byId('can-clear')?.click();
    TestBed.tick();
    expect(latestRows()).toHaveLength(0);
    expect(byId('inspector-latest-meta')).not.toBeNull();
    expect(text('inspector-prev-data')).toBe('11 22 33 44');
  });

  it('clears Latest Values rows even when UI follow is paused, and shows arriving frames on resume', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    sendFrames([
      [1, 10.0, 0, 0x100, 0, 2, '1122'],
      [2, 20.0, 0, 0x200, 0, 2, '3344'],
    ]);
    await advance();

    await switchToLatestView();
    expect(latestRows()).toHaveLength(2);

    // Pause follow then click Clear display -> Latest rows & Clear button must both reset cleanly
    byId('can-pause-follow')?.click();
    TestBed.tick();
    byId('can-clear')?.click();
    TestBed.tick();

    expect(latestRows()).toHaveLength(0);
    expect((byId('can-clear') as HTMLButtonElement).disabled).toBe(true);
    expect(byId('can-filtered-empty')).toBeNull();

    // Subsequent arriving frames are held behind pause banner until resumed
    sendFrames([[3, 30.0, 0, 0x300, 0, 2, '5566']]);
    await advance();
    expect(latestRows()).toHaveLength(0);
    expect(text('can-paused-badge')).toContain('+1');

    byId('can-resume-follow')?.click();
    await settle();
    expect(latestRows()).toHaveLength(1);
    expect(latestRows()[0].textContent).toContain('0x300');
  });

  it('detects stale IDs as simulation advances, suppresses false stale when paused, and preserves pre-end staleness on ended runs', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    sendLauncherState(false);
    sendFrames([
      [1, 100.0, 0, 0x100, 0, 2, 'AA01'],
      [2, 120.0, 0, 0x100, 0, 2, 'AA02'], // interval 20ms -> threshold 500ms
      [3, 120.0, 0, 0x200, 0, 2, 'BB01'],
    ]);
    await advance();

    await switchToLatestView();
    expect(latestRows()).toHaveLength(2);
    expect(
      latestRows()[0].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('changed');

    // Advance virtual time to 700ms (0x100 lastAt=120 -> elapsed 580 > 500 => stale; 0x200 updates at 680 => active/changed)
    sendFrames([[4, 680.0, 0, 0x200, 0, 2, 'BB02']]);
    sendLauncherTime(700.0);
    await advance();

    expect(
      latestRows()[0].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('stale');
    expect(
      latestRows()[1].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('changed');

    // Pause simulation -> virtual time freezes, so active 0x200 stays non-stale (no false alarm)
    // while already-silent 0x100 keeps its virtual-time stale status visible for inspection.
    sendLauncherState(true, 700.0);
    await advance();
    expect(
      latestRows()[0].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('stale');
    expect(
      latestRows()[1].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('changed');

    // Resume simulation -> both keep consistent status
    sendLauncherState(false);
    await advance();
    expect(
      latestRows()[0].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('stale');

    // Pause UI follow -> advancing live simMs in background does NOT falsely mark frozen active row 0x200 as stale
    byId('can-pause-follow')?.click();
    TestBed.tick();
    sendLauncherTime(5000.0);
    await advance();
    expect(
      latestRows()[1].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('changed');

    // Resume follow & end run at t=700ms: 0x100 stopped at 120ms before run end so it stays stale; 0x200 was updated at 680ms
    byId('can-resume-follow')?.click();
    TestBed.tick();
    sendHello(baseCanSummary({ state: 'ended', total_frames: 4 }), 'run-ended');
    sendFrames(
      [
        [1, 100.0, 0, 0x100, 0, 2, 'AA01'],
        [2, 120.0, 0, 0x100, 0, 2, 'AA02'],
        [3, 680.0, 0, 0x200, 0, 2, 'BB01'],
      ],
      { runId: 'run-ended' },
    );
    await advance();
    expect(
      latestRows()[0].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('stale');
    expect(
      latestRows()[1].querySelector('[data-testid="latest-status"]')?.getAttribute('data-status'),
    ).toBe('active');
  });

  it('keeps J1939 Latest Values rows separated by Dest / Global / PDU2 and shares filters + excluded STD banner', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    sendFrames([
      [1, 0.0, 0, 0x123, 0, 2, '0102'], // STD (excluded in J1939)
      [2, 5.0, 0, 0x18ef2100, 1, 2, 'AA01'], // PDU1 PGN 0xEF00 -> DA 0x21
      [3, 10.0, 0, 0x18ef3300, 1, 2, 'BB01'], // PDU1 PGN 0xEF00 -> DA 0x33
      [4, 15.0, 0, 0x18efff00, 1, 2, 'CC01'], // PDU1 PGN 0xEF00 -> Global 0xFF
      [5, 20.0, 0, 0x0cf00400, 1, 4, '01020304'], // PDU2 PGN 0xF004 -> None
      [6, 35.0, 0, 0x18ef2100, 1, 2, 'AA99'], // Update DA 0x21 byte 1
    ]);
    await advance();

    await switchToLatestView();
    byId('mode-j1939')?.click();
    TestBed.tick();

    expect(byId('can-latest-table')?.getAttribute('data-mode')).toBe('j1939');
    expect(text('can-j1939-excluded')).toContain('11-bit 標準フレーム 1 件');

    const jRows = latestRows();
    expect(jRows).toHaveLength(4);
    expect(jRows[0].querySelector('[data-da-kind="specific"]')?.textContent?.trim()).toBe('0x21');
    expect(jRows[0].querySelector('[data-testid="latest-count"]')?.textContent?.trim()).toBe('2');
    expect(
      [...jRows[0].querySelectorAll('.byte-changed')].map((s) => s.textContent?.trim()),
    ).toEqual(['99']);
    expect(jRows[1].querySelector('[data-da-kind="specific"]')?.textContent?.trim()).toBe('0x33');
    expect(jRows[2].querySelector('[data-da-kind="global"]')?.textContent?.trim()).toBe('0xFF');
    expect(jRows[3].querySelector('[data-da-kind="none"]')?.textContent?.trim()).toBe('—');

    // Filter by PGN 0xEF00 -> 3 rows (DA 0x21, DA 0x33, Global 0xFF)
    const pgnInput = byId('filter-j1939-pgn') as HTMLInputElement;
    pgnInput.value = '0xEF00';
    pgnInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(latestRows()).toHaveLength(3);
  });

  it('does not trigger can-paused-banner when scrolling up after run has ended or stopped, and clears pause on end', async () => {
    fake.last().open();
    sendHello(baseCanSummary());
    sendFrames([
      [1, 0.0, 0, 0x123, 0, 2, 'AA01'],
      [2, 5.0, 0, 0x124, 0, 2, 'BB02'],
    ]);
    await advance();

    const wrapper = byId('can-table-wrapper')!;
    const comp = fixture.componentInstance as unknown as {
      lastScrollTop: number;
    };
    Object.defineProperty(wrapper, 'scrollHeight', { configurable: true, value: 800 });
    Object.defineProperty(wrapper, 'clientHeight', { configurable: true, value: 300 });
    let scrollTopVal = 500;
    Object.defineProperty(wrapper, 'scrollTop', {
      configurable: true,
      get: () => scrollTopVal,
      set: (v: number) => {
        scrollTopVal = v;
      },
    });

    // While live run is active, scrolling up pauses UI follow and shows banner
    comp.lastScrollTop = 500;
    scrollTopVal = 200;
    wrapper.dispatchEvent(new Event('scroll'));
    TestBed.tick();
    expect(byId('can-paused-banner')).not.toBeNull();

    // Ending the run clears the active pause banner so "simulation and recording continue" does not linger
    sendHello(baseCanSummary({ state: 'ended', total_frames: 2 }), 'run-1');
    await advance();
    expect(byId('can-paused-banner')).toBeNull();

    // Scrolling up further after run ended must NOT re-trigger pause-follow or can-paused-banner
    comp.lastScrollTop = 200;
    scrollTopVal = 40;
    wrapper.dispatchEvent(new Event('scroll'));
    TestBed.tick();
    expect(byId('can-paused-banner')).toBeNull();
    expect((byId('can-pause-follow') as HTMLButtonElement).disabled).toBe(true);
  });

  it('toggles external attach panel, connects/disconnects, shows registry provenance & untimed note, and surfaces errors', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    fake.last().open();
    sendHello(null, null);
    await advance();

    // Toggle external panel open
    expect(byId('can-external-panel')).toBeNull();
    byId('can-external-toggle')?.click();
    TestBed.tick();
    expect(byId('can-external-panel')).not.toBeNull();

    const uriInput = byId('can-external-uri') as HTMLInputElement;
    const netInput = byId('can-external-networks') as HTMLInputElement;
    const nameInput = byId('can-external-name') as HTMLInputElement;
    uriInput.value = 'silkit://127.0.0.1:8500';
    uriInput.dispatchEvent(new Event('input'));
    netInput.value = 'CAN1, CAN2';
    netInput.dispatchEvent(new Event('input'));
    nameInput.value = 'GuiMon';
    nameInput.dispatchEvent(new Event('input'));
    TestBed.tick();

    // 1. Mutually-exclusive 409 error surfaces in can-external-error
    byId('can-external-connect')?.click();
    TestBed.tick();
    const conflictReq = httpMock.expectOne('api/can-monitor');
    expect(conflictReq.request.method).toBe('POST');
    expect(conflictReq.request.body).toEqual({
      registry_uri: 'silkit://127.0.0.1:8500',
      networks: ['CAN1', 'CAN2'],
      participant_name: 'GuiMon',
    });
    conflictReq.flush(
      {
        error: {
          code: 'already-running',
          message:
            'a simulation run is active: stop the run before attaching an external CAN monitor',
          detail: null,
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await settle();
    expect(text('can-external-error')).toContain('a simulation run is active');

    // 2. Successful attach + WS can_status.monitor + untimed CAN frame (at_ms: null -> '—')
    byId('can-external-connect')?.click();
    TestBed.tick();
    const startReq = httpMock.expectOne('api/can-monitor');
    const monitorMeta = {
      id: 'can-monitor-1',
      registry_uri: 'silkit://127.0.0.1:8500',
      networks: ['CAN1', 'CAN2'],
      participant_name: 'GuiMon',
      state: 'recording' as const,
      error: null,
    };
    const monCan = baseCanSummary({ state: 'recording', networks: ['CAN1', 'CAN2'] });
    startReq.flush({ instance: 'inst-1', monitor: { ...monitorMeta, can: monCan } });
    await settle();

    fake.last().send({
      type: 'can_status',
      stream_seq: ++nextStreamSeq,
      run_id: 'can-monitor-1',
      can: monCan,
      monitor: monitorMeta,
    });
    fake.last().send({
      type: 'can_frames',
      run_id: 'can-monitor-1',
      networks: ['CAN1', 'CAN2'],
      frames: [[1, null, 0, 0x123, 4, 4, 'DEADBEEF']],
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      client_dropped: 0,
      latest_seq: 1,
      has_more: false,
    });
    await advance();

    expect(byId('can-external-error')).toBeNull();
    expect(text('can-external-provenance')).toContain('silkit://127.0.0.1:8500');
    expect(byId('can-untimed-note')).not.toBeNull();
    expect(byId('can-external-disconnect')).not.toBeNull();
    expect((byId('can-pause-follow') as HTMLButtonElement).disabled).toBe(false);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('—');
    expect(rows()[0].textContent).toContain('0x123');

    // Pause follow while recording passes null simMs and shows paused banner
    byId('can-pause-follow')?.click();
    TestBed.tick();
    expect(byId('can-paused-banner')).not.toBeNull();

    // No spurious /api/runs/{mon_id}/can/* queries are issued for external monitor
    expect(httpMock.match((req) => req.url.includes('api/runs/'))).toHaveLength(0);

    // 3. Disconnect calls POST api/can-monitor/stop and transitions cleanly to ended (clears pause)
    byId('can-external-disconnect')?.click();
    TestBed.tick();
    const stopReq = httpMock.expectOne('api/can-monitor/stop');
    expect(stopReq.request.method).toBe('POST');
    stopReq.flush({
      instance: 'inst-1',
      monitor: {
        ...monitorMeta,
        state: 'ended',
        can: baseCanSummary({ state: 'ended', networks: ['CAN1', 'CAN2'], total_frames: 1 }),
      },
    });
    await settle();
    fake.last().send({
      type: 'can_status',
      stream_seq: ++nextStreamSeq,
      run_id: 'can-monitor-1',
      can: baseCanSummary({ state: 'ended', networks: ['CAN1', 'CAN2'], total_frames: 1 }),
      monitor: { ...monitorMeta, state: 'ended' },
    });
    await advance();
    expect(byId('can-external-connect')).not.toBeNull();
    expect(byId('can-paused-banner')).toBeNull();
    expect((byId('can-pause-follow') as HTMLButtonElement).disabled).toBe(true);
    expect(text('can-banner-ended')).toContain('外部接続は終了しました');
    expect(httpMock.match((req) => req.url.includes('api/runs/'))).toHaveLength(0);
  });

  it('does not mark external monitor rows stale from a prior Run clock and hides ended banner when failed', async () => {
    fake.last().open();
    sendHello(baseCanSummary({ state: 'recording', networks: ['CAN1'] }), 'run-prev');
    sendLauncherTime(10000, 'run-prev');
    await advance();

    const monitorMeta = {
      id: 'can-monitor-2',
      registry_uri: 'silkit://127.0.0.1:8500',
      networks: ['CAN1'],
      participant_name: null,
      state: 'recording' as const,
      error: null,
    };
    const monCan = baseCanSummary({ state: 'recording', networks: ['CAN1'], total_frames: 1 });
    fake.last().send({
      type: 'can_status',
      stream_seq: ++nextStreamSeq,
      run_id: 'can-monitor-2',
      can: monCan,
      monitor: monitorMeta,
    });
    fake.last().send({
      type: 'can_frames',
      run_id: 'can-monitor-2',
      networks: ['CAN1'],
      frames: [[1, 500, 0, 0x200, 0, 1, 'AA']],
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      client_dropped: 0,
      latest_seq: 1,
      has_more: false,
    });
    await advance();

    await switchToLatestView();
    const latest = latestRows();
    expect(latest).toHaveLength(1);
    expect(latest[0].classList.contains('is-stale')).toBe(false);

    // Pausing external monitor with prior Run clock active does not import prior simMs
    byId('can-pause-follow')?.click();
    TestBed.tick();
    expect(latestRows()[0].classList.contains('is-stale')).toBe(false);

    fake.last().send({
      type: 'can_status',
      stream_seq: ++nextStreamSeq,
      run_id: 'can-monitor-2',
      can: baseCanSummary({ state: 'ended', networks: ['CAN1'], total_frames: 1 }),
      monitor: { ...monitorMeta, state: 'failed', error: 'failed to connect' },
    });
    await advance();

    expect(text('can-external-error')).toContain('failed to connect');
    expect(byId('can-banner-ended')).toBeNull();
    expect(byId('can-paused-banner')).toBeNull();
    expect((byId('can-pause-follow') as HTMLButtonElement).disabled).toBe(true);
    expect(byId('can-visibility-badge')?.getAttribute('data-visibility')).toBe('not-recording');
  });

  it('isolates CanQueryController & CanDensityBar, surfaces dropped.buffer, and renders untimed frames across Raw/J1939/Latest', async () => {
    const httpMock = TestBed.inject(HttpTestingController);
    fake.last().open();

    // 1. Prior normal Run loads summary + buckets and displays CanDensityBar
    sendHello(
      baseCanSummary({ state: 'recording', networks: ['RUN_CAN'], total_frames: 10 }),
      'run-1',
    );
    await advance();
    const runSummaryReq = httpMock.expectOne('api/runs/run-1/can/summary');
    const runBucketsReq = httpMock.expectOne((req) =>
      req.url.startsWith('api/runs/run-1/can/buckets'),
    );
    const retention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 1024,
      chunk_count: 1,
      total_frames: 10,
      retained_frames: 10,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 10,
      oldest_at_ns: 0,
      latest_at_ns: 100_000_000,
      oldest_ms: 0,
      latest_ms: 100,
    };
    runSummaryReq.flush({ format: 1, retention, networks: [] });
    runBucketsReq.flush({
      retention,
      from_ns: 0,
      to_ns: 100_000_000,
      from_ms: 0,
      to_ms: 100,
      buckets: [
        {
          from_ns: 0,
          to_ns: 100_000_000,
          from_ms: 0,
          to_ms: 100,
          count: 10,
          first_seq: 1,
          last_seq: 10,
        },
      ],
      approximate: false,
      complete: true,
      cursor_seq: null,
    });
    await settle();
    expect(el().querySelector('app-can-density-bar')).not.toBeNull();

    // 2. Switch to external monitor -> CanDensityBar hides immediately and ZERO /api/runs/* queries are issued
    const monitorMeta = {
      id: 'can-monitor-iso',
      registry_uri: 'silkit://127.0.0.1:8500',
      networks: ['EXT_CAN'],
      participant_name: null,
      state: 'recording' as const,
      error: null,
    };
    const dropped = { total: 12, queue: 0, stream: 0, untimed: 0, buffer: 12, by_network: {} };
    fake.last().send({
      type: 'can_status',
      stream_seq: ++nextStreamSeq,
      run_id: 'can-monitor-iso',
      can: baseCanSummary({
        state: 'recording',
        networks: ['EXT_CAN'],
        total_frames: 14,
        kept_frames: 2,
        oldest_seq: 13,
        latest_seq: 14,
        dropped,
      }),
      monitor: monitorMeta,
    });
    fake.last().send({
      type: 'can_frames',
      run_id: 'can-monitor-iso',
      networks: ['EXT_CAN'],
      frames: [
        [13, null, 0, 0x123, 0, 2, '1122'],
        [14, null, 0, 0x0cf00400, 1, 8, '0102030405060708'],
      ],
      dropped,
      client_dropped: 0,
      latest_seq: 14,
      has_more: false,
    });
    await advance();

    expect(httpMock.match((req) => req.url.includes('api/runs/'))).toHaveLength(0);
    expect(el().querySelector('app-can-density-bar')).toBeNull();
    expect(byId('can-retention-evicted')).toBeNull();

    // 3. dropped.buffer is surfaced in drop banner & breakdown for external monitor sessions
    expect(byId('can-dropped-banner')).not.toBeNull();
    expect(text('can-dropped-banner')).toContain('12');
    const bufferDropItem = el().querySelector(
      '[data-testid="can-dropped-breakdown"] [data-drop-kind="buffer"]',
    );
    expect(bufferDropItem).not.toBeNull();
    expect(bufferDropItem?.textContent).toContain('12');

    // 4. Untimed frames render '—' in Raw, J1939, and Latest Values without staleness
    expect(byId('can-untimed-note')).not.toBeNull();
    expect(rows()).toHaveLength(2);
    expect(rows()[0].querySelectorAll('td')[0].textContent?.trim()).toBe('—');
    expect(rows()[0].querySelectorAll('td')[1].textContent?.trim()).toBe('—');

    byId('mode-j1939')?.click();
    await settle();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].querySelectorAll('td')[0].textContent?.trim()).toBe('—');
    expect(rows()[0].textContent).toContain('0xF004');

    await switchToLatestView();
    expect(latestRows()).toHaveLength(1);
    expect(latestRows()[0].classList.contains('is-stale')).toBe(false);
    expect(latestRows()[0].querySelector('[data-testid="latest-time"]')?.textContent?.trim()).toBe(
      '—',
    );

    // Even after transitioning external monitor to ended, still ZERO /api/runs/* queries
    fake.last().send({
      type: 'can_status',
      stream_seq: ++nextStreamSeq,
      run_id: 'can-monitor-iso',
      can: baseCanSummary({ state: 'ended', networks: ['EXT_CAN'], total_frames: 14, dropped }),
      monitor: { ...monitorMeta, state: 'ended' },
    });
    await advance();
    expect(httpMock.match((req) => req.url.includes('api/runs/'))).toHaveLength(0);
    expect(el().querySelector('app-can-density-bar')).toBeNull();
  });
});

describe('CanPage replay & cross-navigation', () => {
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let router: Router;
  let queryParams$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let fixture: ComponentFixture<CanPage>;

  beforeEach(async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    queryParams$ = new BehaviorSubject(convertToParamMap({}));
    const activatedRouteStub = {
      queryParamMap: queryParams$.asObservable(),
      get snapshot() {
        return { queryParamMap: queryParams$.value };
      },
    };
    await TestBed.configureTestingModule({
      imports: [CanPage],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: activatedRouteStub },
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    }).compileComponents();
    httpMock = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
    fixture = TestBed.createComponent(CanPage);
    TestBed.tick();
  });

  afterEach(() => {
    httpMock.match(
      (req) =>
        req.url === 'api/app' ||
        req.url === 'api/can-codecs' ||
        req.url === 'api/can-codecs/decode-batch' ||
        req.url.startsWith('api/runs/'),
    );
    httpMock.verify();
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const byId = (testId: string) => el().querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const text = (testId: string) => byId(testId)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const rows = () => [...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-row"]')];
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
  };

  function timelineDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 100,
      scenario: {
        file: 'scenarios/fails.yaml',
        name: 'speed too high',
        status: 'failed',
        over_at_ms: 50,
      },
      variables: [],
      steps: [
        { index: 1, kind: 'set', status: 'passed', start_ms: 0, at_ms: 0 },
        {
          index: 2,
          kind: 'expect',
          status: 'failed',
          start_ms: 50,
          at_ms: 50,
          failed: { at_ms: 50 },
        },
      ],
      series: [],
      limits: { dropped: [], can_dropped: [] },
      ...extra,
    };
  }

  function sendEndedSession(timelineUrl: string | null) {
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: {
        id: 'run-1',
        run_t0_ms: 0,
        file: 'simulation.yaml',
        speed: 'max',
        state: 'ended',
        phase: 'ended',
        stop: 'none',
        last_seq: 1,
        last_t_ms: 100,
        time: null,
        last_command: null,
        launcher_state: null,
        allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
        timeline_url: timelineUrl,
        intent: { record_can: true },
        check: null,
        participants: [],
        findings: [],
        result: null,
        launcher: {
          mode: 'cold',
          pid: 1,
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
        log: {},
        problems: [],
        problems_omitted: 0,
        scenario: null,
        can: {
          state: 'ended',
          reason: null,
          networks: ['J1939_CAN'],
          total_frames: 1,
          kept_frames: 1,
          oldest_seq: 1,
          latest_seq: 1,
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        },
      },
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: 'run-1', last_seq: 1 });
  }

  it('loads replay from ?timeline= with auth header, auto-expands renderWindow for ?at=, highlights nearest row, and navigates back to Run Timeline', async () => {
    sendEndedSession('api/timeline/run-1');
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    // Build 340 frames so frame #10 at 10ms sits outside DEFAULT_RENDER_WINDOW (300)
    const frames = Array.from({ length: DEFAULT_RENDER_WINDOW + 40 }, (_, i) => ({
      at_ms: i + 1,
      network: 'J1939_CAN',
      id: 0x18ef2100,
      extended: true,
      dlc: 2,
      data: 'AA01',
    }));

    queryParams$.next(
      convertToParamMap({ timeline: '/api/timeline/run-1', at: '10', mode: 'j1939' }),
    );
    TestBed.tick();

    const req = httpMock.expectOne('api/timeline/run-1');
    expect(req.request.headers.get('Authorization')).toBe('Bearer secret');
    req.flush(JSON.stringify(timelineDoc({ can_frames: frames })));
    await settle();

    expect(byId('can-replay-banner')).not.toBeNull();
    expect(text('can-replay-title')).toBe('speed too high');
    expect(text('can-focus-badge')).toContain('10.000');
    expect(byId('can-trace-table')?.getAttribute('data-mode')).toBe('j1939');

    // Nearest frame (#10 at 10ms) forced renderWindow expansion, is highlighted, and auto-selected in Inspector
    const nearest = el().querySelector<HTMLElement>(
      '[data-testid="can-row"][data-focus-nearest="true"]',
    );
    expect(nearest).not.toBeNull();
    expect(nearest?.getAttribute('data-seq')).toBe('10');
    expect(byId('can-inspector')).not.toBeNull();
    expect(text('inspector-time')).toBe('10.000');

    // Matching current session -> shows both Router jump button and standalone tab link
    const tabLink = byId('can-open-timeline-tab') as HTMLAnchorElement | null;
    expect(tabLink?.getAttribute('href')).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2Frun-1&at=10&lang=ja',
    );

    byId('can-open-timeline-at')?.click();
    expect(navSpy).toHaveBeenCalledWith(['/'], { queryParams: { at: 10 } });

    // Clicking "ライブへ戻る" exits replay cleanly
    byId('can-back-live')?.click();
    TestBed.tick();
    expect(byId('can-replay-banner')).toBeNull();
    expect(navSpy).toHaveBeenCalledWith(['/can'], {
      queryParams: { timeline: null, at: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  it('rejects external and traversal ?timeline= URLs with an explicit error banner and no HTTP fetch', () => {
    for (const bad of [
      'https://evil.example/api/timeline/1',
      '//evil.example/api/timeline/1',
      'api/timeline/../session',
      'api/timeline/..',
    ]) {
      queryParams$.next(convertToParamMap({ timeline: bad }));
      TestBed.tick();
      expect(byId('can-replay-error')).not.toBeNull();
      expect(byId('can-replay-banner')).toBeNull();
    }
  });

  it('explicitly distinguishes not-recorded, empty-recorded, and dropped frames in replay, plus standalone link for non-active run', async () => {
    // 1. not-recorded (can_frames omitted)
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/other-run' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/other-run').flush(JSON.stringify(timelineDoc()));
    TestBed.tick();
    expect(byId('can-banner-not-recorded')).not.toBeNull();
    expect(byId('can-banner-empty-recorded')).toBeNull();

    // 2. empty-recorded with dropped frames
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/empty-run' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/empty-run').flush(
      JSON.stringify(
        timelineDoc({
          can_frames: [],
          limits: {
            dropped: [],
            can_dropped: [{ network: 'J1939_CAN', dropped: 3, untimed_dropped: 1 }],
          },
        }),
      ),
    );
    TestBed.tick();
    expect(byId('can-banner-empty-recorded')).not.toBeNull();
    expect(byId('can-banner-not-recorded')).toBeNull();
    expect(byId('can-dropped-banner')).not.toBeNull();
    expect(text('can-dropped-banner')).toContain('4');

    // 3. non-active run with frames shows standalone timeline link without Run-page button
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/older-run', at: '20' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/older-run').flush(
      JSON.stringify(
        timelineDoc({
          can_frames: [
            {
              at_ms: 20,
              network: 'J1939_CAN',
              id: 0x18eaff17,
              extended: true,
              dlc: 3,
              data: '04F000',
            },
          ],
        }),
      ),
    );
    await settle();
    expect(rows()).toHaveLength(1);
    expect(byId('can-open-timeline-at')).toBeNull();
    expect(byId('can-open-timeline-tab')?.getAttribute('href')).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2Folder-run&at=20&lang=ja',
    );
  });

  it('loads a local .timeline.json file via file input and shows an error banner on malformed files', async () => {
    const fileInput = byId('can-file-input') as HTMLInputElement;
    const validFile = new File(
      [
        JSON.stringify(
          timelineDoc({
            can_frames: [
              {
                at_ms: 15,
                network: 'J1939_CAN',
                id: 0x18ef2100,
                extended: true,
                dlc: 2,
                data: '1122',
              },
              {
                at_ms: 25,
                network: 'J1939_CAN',
                id: 0x18efff00,
                extended: true,
                dlc: 2,
                data: '3344',
              },
            ],
          }),
        ),
      ],
      'sample.timeline.json',
      { type: 'application/json' },
    );

    const comp = fixture.componentInstance as unknown as {
      onFileSelected(ev: Event): Promise<void>;
    };
    await comp.onFileSelected({
      target: { files: [validFile], value: 'sample.timeline.json' } as unknown as HTMLInputElement,
    } as unknown as Event);
    await settle();

    expect(fileInput).not.toBeNull();
    expect(byId('can-replay-banner')).not.toBeNull();
    expect(rows()).toHaveLength(2);

    // Malformed JSON shows explicit error banner
    const badFile = new File(['not-json'], 'broken.json', { type: 'application/json' });
    await comp.onFileSelected({
      target: { files: [badFile], value: 'broken.json' } as unknown as HTMLInputElement,
    } as unknown as Event);
    TestBed.tick();

    expect(byId('can-replay-error')).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it('re-focuses failure frame from replay banner button even when focusAtMs already equals failureAtMs', async () => {
    const frames = Array.from({ length: DEFAULT_RENDER_WINDOW + 40 }, (_, i) => ({
      at_ms: i + 1,
      network: 'J1939_CAN',
      id: 0x18ef2100 + i,
      extended: true,
      dlc: 2,
      data: 'AA01',
    }));

    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/fail-run', at: '50' }));
    TestBed.tick();
    httpMock
      .expectOne('api/timeline/fail-run')
      .flush(JSON.stringify(timelineDoc({ can_frames: frames })));
    await settle();

    expect(text('inspector-time')).toBe('50.000');

    // Selecting another rendered row and then clicking the failure button re-selects the failure frame
    const rendered = rows();
    const otherRow = rendered.find((r) => r.getAttribute('data-seq') !== '50')!;
    const otherSeq = Number(otherRow.getAttribute('data-seq'));
    otherRow.click();
    TestBed.tick();
    expect(text('inspector-time')).toBe(`${otherSeq}.000`);

    byId('can-replay-failure-btn')?.click();
    TestBed.tick();
    expect(text('inspector-time')).toBe('50.000');

    // Closing Inspector and then clicking the failure button re-opens Inspector at the failure frame
    byId('inspector-close')?.click();
    TestBed.tick();
    expect(byId('can-inspector')).toBeNull();

    byId('can-replay-failure-btn')?.click();
    TestBed.tick();
    expect(byId('can-inspector')).not.toBeNull();
    expect(text('inspector-time')).toBe('50.000');

    // Switching to Latest view, clicking a row, then clicking the failure button returns to Trace and clears latest metadata
    byId('view-latest')?.click();
    await settle();
    const latest = el().querySelector<HTMLElement>('[data-testid="can-latest-row"]');
    expect(latest).not.toBeNull();
    latest?.click();
    TestBed.tick();
    expect(byId('inspector-latest-meta')).not.toBeNull();

    byId('can-replay-failure-btn')?.click();
    await settle();
    expect(byId('can-trace-table')).not.toBeNull();
    expect(byId('inspector-latest-meta')).toBeNull();
    expect(text('inspector-time')).toBe('50.000');
  });

  it('does not bounce back on can-reset-window during ?at= replay and re-expands on failure button click', () => {
    const frames = Array.from({ length: DEFAULT_RENDER_WINDOW + 40 }, (_, i) => ({
      at_ms: i + 1,
      network: 'J1939_CAN',
      id: 0x18ef2100,
      extended: true,
      dlc: 2,
      data: 'AA01',
    }));

    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/fail-window', at: '10' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/fail-window').flush(
      JSON.stringify(
        timelineDoc({
          scenario: {
            file: 'scenarios/fails.yaml',
            name: 'window test',
            status: 'failed',
            over_at_ms: 10,
          },
          steps: [
            {
              index: 1,
              kind: 'expect',
              status: 'failed',
              start_ms: 10,
              at_ms: 10,
              failed: { at_ms: 10 },
            },
          ],
          can_frames: frames,
        }),
      ),
    );
    TestBed.tick();

    const comp = fixture.componentInstance as unknown as {
      renderedFrames(): readonly { seq: number }[];
    };
    expect(comp.renderedFrames()).toHaveLength(331);
    expect(rows().length).toBeLessThan(100);

    // Load all 340 frames so can-reset-window appears (hiddenEarlierCount === 0), then reset to DEFAULT_RENDER_WINDOW
    byId('can-load-earlier')?.click();
    TestBed.tick();
    expect(comp.renderedFrames()).toHaveLength(340);

    byId('can-reset-window')?.click();
    TestBed.tick();
    expect(comp.renderedFrames()).toHaveLength(DEFAULT_RENDER_WINDOW);

    byId('can-replay-failure-btn')?.click();
    TestBed.tick();
    expect(comp.renderedFrames()).toHaveLength(331);
    expect(text('inspector-time')).toBe('10.000');
  });

  it('tracks replay cursor dynamically for active faults, renders Tap asymmetry warning, and clears on returnToLive or file reload', async () => {
    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/fault-run', at: '120' }));
    await settle();
    httpMock.expectOne('api/timeline/fault-run').flush(
      JSON.stringify(
        timelineDoc({
          recorded_to_ms: 400,
          can_frames: [
            { at_ms: 50, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: '1122' },
            { at_ms: 120, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: '3344' },
            { at_ms: 200, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: '5566' },
            { at_ms: 250, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: '7788' },
          ],
          faults: [
            {
              index: 0,
              placement: 'can_bus_simulator',
              network: 'CAN1',
              participant: 'Brake',
              controller: 'CanCtrl0',
              direction: 'rx',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'requested_end',
              drop_counts: { tx_canceled: 0, rx_suppressed: 4 },
              matched_controllers: 1,
            },
            {
              index: 1,
              placement: 'can_bus_simulator',
              network: 'CAN1',
              participant: 'Engine',
              controller: null,
              direction: 'tx',
              requested_start_ms: 220,
              requested_end_ms: 280,
              effective_start_ms: 220,
              effective_end_ms: 280,
              end_reason: 'requested_end',
              drop_counts: { tx_canceled: 2, rx_suppressed: 0 },
              matched_controllers: 1,
            },
          ],
        }),
      ),
    );
    await settle();

    // At ?at=120 (inside [100, 200) rx fault): banner + Tap asymmetry warning + fault details shown
    expect(byId('can-replay-fault-chips')).not.toBeNull();
    const banner = byId('can-fault-banner');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('data-tap-asymmetry')).toBe('true');
    expect(byId('can-tap-asymmetry-warning')?.textContent).toContain('Bus Observer View');
    expect(text('can-fault-target')).toBe('Brake / CanCtrl0');
    expect(text('can-fault-drops')).toContain('RX 抑止: 4');

    // Click frame row at 200 ms (half-open boundary: outside [100, 200) and before [220, 280)) -> banner hidden
    rows()[2].click();
    await settle();
    expect(byId('can-fault-banner')).toBeNull();

    // Click frame row at 250 ms (inside [220, 280) bus-sim tx fault) -> banner shown WITHOUT Tap asymmetry warning
    rows()[3].click();
    await settle();
    expect(byId('can-fault-banner')).not.toBeNull();
    expect(byId('can-fault-banner')?.getAttribute('data-tap-asymmetry')).toBe('false');
    expect(byId('can-tap-asymmetry-warning')).toBeNull();
    expect(text('can-fault-drops')).toContain('TX キャンセル: 2');

    // Click fault #1 quick-jump chip -> jumps back into [100, 200) rx fault
    const chips = [...el().querySelectorAll<HTMLButtonElement>('[data-testid="can-fault-chip"]')];
    expect(chips).toHaveLength(2);
    chips[0].click();
    await settle();
    expect(byId('can-fault-banner')?.getAttribute('data-tap-asymmetry')).toBe('true');
    expect(byId('can-tap-asymmetry-warning')).not.toBeNull();

    // returnToLive() clears active fault banner & cursor cleanly
    const navSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    byId('can-back-live')?.click();
    await settle();
    expect(navSpy).toHaveBeenCalledWith(['/can'], {
      queryParams: { timeline: null, at: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    expect(byId('can-fault-banner')).toBeNull();
    expect(byId('can-replay-fault-chips')).toBeNull();
  });

  it('renders duplicate fault.index entries cleanly without Angular tracking errors', async () => {
    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/dup-faults', at: '120' }));
    await settle();
    httpMock.expectOne('api/timeline/dup-faults').flush(
      JSON.stringify(
        timelineDoc({
          recorded_to_ms: 300,
          can_frames: [
            { at_ms: 120, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: '1122' },
          ],
          faults: [
            {
              index: 0,
              placement: 'can_bus_simulator',
              network: 'CAN1',
              participant: 'Brake',
              direction: 'rx',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'requested_end',
              drop_counts: { tx_canceled: 0, rx_suppressed: 2 },
              matched_controllers: 1,
            },
            {
              index: 0,
              placement: 'ecu_gate',
              network: 'CAN2',
              participant: 'Gateway',
              direction: 'both',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'requested_end',
              drop_counts: { tx_canceled: 1, rx_suppressed: 1 },
              matched_controllers: 1,
            },
          ],
        }),
      ),
    );
    await settle();

    expect(el().querySelectorAll('[data-testid="can-fault-chip"]')).toHaveLength(2);
    expect(el().querySelectorAll('[data-testid="can-active-fault-item"]')).toHaveLength(2);
  });

  it('hides CanFaultBanner in live external monitor mode and preserves it in Replay after monitor ends', async () => {
    // 1. Live external monitor mode renders no CanFaultBanner and issues no /api/runs/* queries
    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: null,
      allowed: {
        start: { ok: true, reason: null, message: null, caution: null },
        stop: { ok: true, reason: null, message: null, caution: null },
        force: { ok: true, reason: null, message: null, caution: null },
        save: { ok: true, reason: null, message: null, caution: null },
      },
      replay: null,
      can_monitor: {
        id: 'can-monitor-fault-iso',
        registry_uri: 'silkit://127.0.0.1:9500',
        networks: ['CAN1', 'CAN2'],
        participant_name: 'ReloadMon',
        state: 'recording',
        error: null,
        can: {
          state: 'recording',
          reason: null,
          networks: ['CAN1', 'CAN2'],
          total_frames: 0,
          kept_frames: 0,
          oldest_seq: null,
          latest_seq: 0,
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    expect(byId('can-fault-banner')).toBeNull();
    expect(byId('can-replay-fault-chips')).toBeNull();
    expect(httpMock.match((req) => req.url.includes('api/runs/'))).toHaveLength(0);

    // Panel inputs sync from attached external monitor on reload when untouched
    (byId('can-external-toggle') as HTMLButtonElement).click();
    await settle();
    const extLabels = [...(byId('can-external-panel')?.querySelectorAll('.f-lbl') ?? [])].map((n) =>
      n.textContent?.trim(),
    );
    expect(extLabels).toEqual(['レジストリ URI', 'ネットワーク', '参加者名']);
    expect((byId('can-external-uri') as HTMLInputElement).value).toBe('silkit://127.0.0.1:9500');
    expect((byId('can-external-networks') as HTMLInputElement).value).toBe('CAN1, CAN2');
    expect((byId('can-external-name') as HTMLInputElement).value).toBe('ReloadMon');

    // 2. After external monitor ends (externalMonitor() remains non-null with state: 'ended'),
    //    opening a .timeline.json Replay with faults must still render CanFaultBanner!
    fake.last().send({
      type: 'can_status',
      run_id: null,
      can: {
        state: 'ended',
        reason: null,
        networks: ['CAN1', 'CAN2'],
        total_frames: 0,
        kept_frames: 0,
        oldest_seq: null,
        latest_seq: 0,
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      },
      monitor: {
        id: 'can-monitor-fault-iso',
        registry_uri: 'silkit://127.0.0.1:9500',
        networks: ['CAN1', 'CAN2'],
        participant_name: 'ReloadMon',
        state: 'ended',
        error: null,
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/fault-ext', at: '120' }));
    await settle();
    httpMock.expectOne('api/timeline/fault-ext').flush(
      JSON.stringify(
        timelineDoc({
          recorded_to_ms: 300,
          can_frames: [
            { at_ms: 120, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: '1122' },
          ],
          faults: [
            {
              index: 0,
              placement: 'can_bus_simulator',
              network: 'CAN1',
              participant: 'Brake',
              direction: 'rx',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'requested_end',
              drop_counts: { tx_canceled: 0, rx_suppressed: 3 },
              matched_controllers: 1,
            },
          ],
        }),
      ),
    );
    await settle();

    expect(byId('can-fault-banner')).not.toBeNull();
    expect(byId('can-replay-fault-chips')).not.toBeNull();
    expect(el().querySelectorAll('[data-testid="can-active-fault-item"]')).toHaveLength(1);
  });

  it('keeps externalActionError across WS session ticks during a Live Run and clears it on source switch', async () => {
    const allowed = {
      start: { ok: false, reason: 'already-running', message: 'running', caution: null },
      stop: { ok: true, reason: null, message: null, caution: null },
      force: { ok: true, reason: null, message: null, caution: null },
      save: { ok: true, reason: null, message: null, caution: null },
    };
    const runningSession = (runId: string, timeMs: number) => ({
      id: runId,
      run_t0_ms: 0,
      file: 'sim.yaml',
      speed: '1',
      state: 'running' as const,
      phase: 'running' as const,
      stop: 'none' as const,
      last_seq: timeMs,
      last_t_ms: timeMs,
      time: { at_ms: timeMs, paused: false, speed: '1' },
      last_command: null,
      launcher_state: null,
      allowed,
      timeline_url: null,
      intent: { record_can: true },
      check: null,
      participants: [],
      findings: [],
      result: null,
      launcher: {
        mode: 'cold' as const,
        pid: 1,
        running: true,
        process_alive: true,
        exit_code: null,
        signal: null,
        silent_s: null,
      },
      log: {},
      problems: [],
      can: {
        state: 'recording' as const,
        reason: null,
        networks: ['CAN1'],
        total_frames: 0,
        kept_frames: 0,
        oldest_seq: null,
        latest_seq: 0,
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      },
    });

    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'running', config: 'sim.yaml', reason: null, message: null },
      session: runningSession('run-err-1', 10),
      allowed,
      replay: null,
      can_monitor: null,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    // Flush initial overview queries for run-err-1
    for (const req of httpMock.match((r) => r.url.includes('api/runs/run-err-1/can/'))) {
      req.flush(
        req.request.url.includes('/summary')
          ? {
              retention: {
                total_frames: 0,
                retained_frames: 0,
                dropped_frames: 0,
                untimed_dropped: 0,
                oldest_seq: null,
                latest_seq: 0,
                retained_from_ns: null,
                retained_to_ns: null,
                retained_from_ms: null,
                retained_to_ms: null,
                dropped_from_ns: null,
                dropped_before_ns: null,
                dropped_from_ms: null,
                dropped_before_ms: null,
                capacity_bytes: 1024,
                used_bytes: 0,
              },
              networks: [],
            }
          : {
              retention: {
                total_frames: 0,
                retained_frames: 0,
                dropped_frames: 0,
                untimed_dropped: 0,
                oldest_seq: null,
                latest_seq: 0,
                retained_from_ns: null,
                retained_to_ns: null,
                retained_from_ms: null,
                retained_to_ms: null,
                dropped_from_ns: null,
                dropped_before_ns: null,
                dropped_from_ms: null,
                dropped_before_ms: null,
                capacity_bytes: 1024,
                used_bytes: 0,
              },
              from_ns: 0,
              to_ns: 0,
              from_ms: 0,
              to_ms: 0,
              buckets: [],
              approximate: false,
              complete: true,
              cursor_seq: null,
            },
      );
    }
    await settle();

    // Open external panel and trigger a 409 already-running response
    (byId('can-external-toggle') as HTMLButtonElement).click();
    await settle();
    (byId('can-external-connect') as HTMLButtonElement).click();
    await settle();
    httpMock.expectOne('api/can-monitor').flush(
      {
        error: {
          code: 'already-running',
          message:
            'a simulation run is active: stop the run before attaching an external CAN monitor',
          detail: null,
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await settle();
    expect(byId('can-external-error')?.textContent).toContain('a simulation run is active');

    // Incoming WS session/time ticks during the same Live Run must NOT erase externalActionError
    fake.last().send({
      type: 'session',
      stream_seq: 2,
      session: runningSession('run-err-1', 100),
      allowed,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    expect(byId('can-external-error')?.textContent).toContain('a simulation run is active');

    // Switching to a new Live Run clears stale externalActionError
    fake.last().send({
      type: 'session',
      stream_seq: 3,
      session: runningSession('run-err-2', 0),
      allowed,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    for (const req of httpMock.match((r) => r.url.includes('api/runs/run-err-2/can/'))) {
      req.flush(
        req.request.url.includes('/summary')
          ? {
              retention: {
                total_frames: 0,
                retained_frames: 0,
                dropped_frames: 0,
                untimed_dropped: 0,
                oldest_seq: null,
                latest_seq: 0,
                retained_from_ns: null,
                retained_to_ns: null,
                retained_from_ms: null,
                retained_to_ms: null,
                dropped_from_ns: null,
                dropped_before_ns: null,
                dropped_from_ms: null,
                dropped_before_ms: null,
                capacity_bytes: 1024,
                used_bytes: 0,
              },
              networks: [],
            }
          : {
              retention: {
                total_frames: 0,
                retained_frames: 0,
                dropped_frames: 0,
                untimed_dropped: 0,
                oldest_seq: null,
                latest_seq: 0,
                retained_from_ns: null,
                retained_to_ns: null,
                retained_from_ms: null,
                retained_to_ms: null,
                dropped_from_ns: null,
                dropped_before_ns: null,
                dropped_from_ms: null,
                dropped_before_ms: null,
                capacity_bytes: 1024,
                used_bytes: 0,
              },
              from_ns: 0,
              to_ns: 0,
              from_ms: 0,
              to_ms: 0,
              buckets: [],
              approximate: false,
              complete: true,
              cursor_seq: null,
            },
      );
    }
    await settle();
    expect(byId('can-external-error')).toBeNull();
  });
});

describe('CanPage live update throttling (10 Hz)', () => {
  let fake: FakeWebSockets;
  let fixture: ComponentFixture<CanPage>;

  beforeEach(async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    await TestBed.configureTestingModule({
      imports: [CanPage],
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
        {
          provide: GUI_FRONT,
          useFactory: () => {
            const auth = inject(AuthToken);
            const errors = inject(ErrorHandler);
            return createFront({
              baseUrl: inject(DOCUMENT).baseURI,
              token: () => auth.token(),
              http: httpClientTransport(inject(HttpClient)),
              socket: inject(SOCKET_FACTORY),
              batchMs: 10,
              onError: (error) => errors.handleError(error),
            });
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CanPage);
    TestBed.tick();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const byId = (testId: string) => el().querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const rows = () => [...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-row"]')];
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
  };

  function startRecordingRun() {
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-throttle',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: {
        id: 'run-throttle',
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
          networks: ['CAN_A'],
          total_frames: 0,
          kept_frames: 0,
          oldest_seq: null,
          latest_seq: 0,
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        },
      },
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: 'run-throttle', last_seq: 1 });
  }

  function sendBurst(seqs: number[]) {
    fake.last().send({
      type: 'can_frames',
      run_id: 'run-throttle',
      networks: ['CAN_A'],
      frames: seqs.map((seq) => [seq, seq * 1.0, 0, 0x123, 0, 2, 'AA01']),
      latest_seq: seqs.at(-1) ?? 0,
      client_dropped: 0,
      has_more: false,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    });
  }

  it('coalesces rapid live can_frames bursts to at most 100 ms (10 Hz) while keeping pause/resume immediate', async () => {
    expect(LIVE_UPDATE_THROTTLE_MS).toBe(100);
    startRecordingRun();
    await vi.advanceTimersByTimeAsync(10);
    TestBed.tick();

    // Leading edge: first live burst renders immediately
    sendBurst([1, 2]);
    await vi.advanceTimersByTimeAsync(10);
    await settle();
    expect(rows()).toHaveLength(2);

    // Three rapid bursts arrive within < 100 ms -> coalesced (UI stays at 2 rows until 100 ms elapses)
    sendBurst([3, 4]);
    await vi.advanceTimersByTimeAsync(20);
    await settle();
    expect(rows()).toHaveLength(2);

    sendBurst([5, 6]);
    await vi.advanceTimersByTimeAsync(20);
    await settle();
    expect(rows()).toHaveLength(2);

    sendBurst([7, 8]);
    await vi.advanceTimersByTimeAsync(20);
    await settle();
    expect(rows()).toHaveLength(2);

    // Once the 100 ms throttle window completes, all 8 frames flush in one UI update
    await vi.advanceTimersByTimeAsync(40);
    await settle();
    expect(rows()).toHaveLength(8);

    // Pause mid-window stays immediately responsive
    sendBurst([9, 10]);
    await vi.advanceTimersByTimeAsync(20);
    await settle();
    expect(rows()).toHaveLength(8); // still throttled

    byId('can-pause-follow')?.click();
    await settle();
    expect(byId('can-paused-banner')).not.toBeNull();
    expect(rows()).toHaveLength(10); // frozen at exact moment of pause

    // Frames arriving while paused do not update rows, and Resume flushes immediately without waiting 100 ms
    sendBurst([11, 12]);
    await vi.advanceTimersByTimeAsync(20);
    await settle();
    expect(rows()).toHaveLength(10);

    byId('can-resume-follow')?.click();
    await settle();
    expect(byId('can-paused-banner')).toBeNull();
    expect(rows()).toHaveLength(12);
  });
});

describe('CanPage server-backed scrollback, density bar, sparse progress & eviction banners', () => {
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let fixture: ComponentFixture<CanPage>;

  beforeEach(async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    await TestBed.configureTestingModule({
      imports: [CanPage],
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    }).compileComponents();
    httpMock = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(CanPage);
    TestBed.tick();
  });

  afterEach(() => {
    httpMock.match((req) => req.url === 'api/app' || req.url === 'api/can-codecs');
    httpMock.verify();
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const byId = (testId: string) => el().querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const text = (testId: string) => byId(testId)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const rows = () => [...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-row"]')];
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
  };

  function makeRetention(extra: Record<string, unknown> = {}) {
    return {
      available: true,
      recording: true,
      closed: false,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 262_144,
      chunk_count: 4,
      total_frames: 5_000,
      retained_frames: 4_800,
      dropped_frames: 200,
      untimed_dropped: 0,
      oldest_seq: 201,
      latest_seq: 5_000,
      oldest_at_ns: 200_000_000,
      latest_at_ns: 5_000_000_000,
      oldest_ms: 200,
      latest_ms: 5_000,
      ...extra,
    };
  }

  function makeQueryItem(seq: number, atMs = seq) {
    return {
      seq,
      at_ns: atMs * 1_000_000,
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

  function startRun(runId = 'run-long') {
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-long',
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
          networks: ['J1939_CAN'],
          total_frames: 5_000,
          kept_frames: 4_000,
          oldest_seq: 1_001,
          latest_seq: 5_000,
          ring_log_backed: true,
          dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
        },
      },
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: runId, last_seq: 1 });
    fake.last().send({
      type: 'can_frames',
      run_id: runId,
      networks: ['J1939_CAN'],
      frames: [
        [4_999, 4_999, 0, 0x0cf00400, 1, 8, '0102030405060708'],
        [5_000, 5_000, 0, 0x0cf00400, 1, 8, '0102030405060708'],
      ],
      latest_seq: 5_000,
      client_dropped: 0,
      has_more: false,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    });
  }

  it('renders eviction banner, density overview bar click-to-jump, server load-earlier, and cancellable sparse-scan progress', async () => {
    startRun('run-long');
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    // Flush initial summary & buckets requests
    const summaryReq = httpMock.expectOne('api/runs/run-long/can/summary');
    summaryReq.flush({
      format: 1,
      retention: makeRetention(),
      networks: [
        {
          name: 'J1939_CAN',
          total_frames: 5_000,
          dropped_frames: 200,
          untimed_dropped: 0,
          dropped_from_ns: 0,
          dropped_before_ns: 200_000_000,
          dropped_from_ms: 0,
          dropped_before_ms: 200,
        },
      ],
    });
    const bucketsReq = httpMock.expectOne((r) => r.url.startsWith('api/runs/run-long/can/buckets'));
    bucketsReq.flush({
      retention: makeRetention(),
      from_ns: 200_000_000,
      to_ns: 5_000_000_000,
      from_ms: 200,
      to_ms: 5_000,
      buckets: [
        {
          from_ns: 200_000_000,
          to_ns: 2_600_000_000,
          from_ms: 200,
          to_ms: 2_600,
          count: 2_400,
          first_seq: 201,
          last_seq: 2_600,
        },
        {
          from_ns: 2_600_000_001,
          to_ns: 5_000_000_000,
          from_ms: 2_600,
          to_ms: 5_000,
          count: 2_400,
          first_seq: 2_601,
          last_seq: 5_000,
        },
      ],
      approximate: false,
      complete: true,
      cursor_seq: null,
    });
    await settle();

    // Honest retention eviction banner & density bar rendered
    expect(byId('can-retention-evicted')).not.toBeNull();
    expect(text('can-retention-evicted')).toContain('200');
    expect(text('can-retention-evicted')).toContain('200.000');
    expect(byId('can-density-bar')).not.toBeNull();
    const buckets = [
      ...el().querySelectorAll<HTMLButtonElement>('[data-testid="can-density-bucket"]'),
    ];
    expect(buckets).toHaveLength(2);

    // Click bucket 0 (200 ms) -> pauses follow and jumps via GET api/runs/run-long/can/frames?from_ms=200...
    buckets[0].click();
    await settle();
    expect(byId('can-paused-banner')).not.toBeNull();

    const jumpReq = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-long/can/frames') &&
        r.url.includes('from_ms=200') &&
        r.url.includes('direction=forward'),
    );
    jumpReq.flush({
      retention: makeRetention(),
      networks: ['J1939_CAN'],
      items: [makeQueryItem(201, 201), makeQueryItem(202, 202)],
      has_more: true,
      scan_limited: false,
      cursor_seq: 202,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 4,
      requested_evicted: true,
    });
    await settle();

    expect(rows().map((r) => r.getAttribute('data-seq'))).toEqual(['201', '202']);
    expect(byId('can-requested-evicted')).not.toBeNull();
    expect(byId('can-load-newer')).not.toBeNull();
    expect(byId('can-return-live-tail')).not.toBeNull();

    // Load newer triggers a scan_limited: true multi-hop scan -> shows progress banner & Cancel button
    byId('can-load-newer')?.click();
    await settle();

    const hop1 = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-long/can/frames') &&
        r.url.includes('after_seq=202') &&
        r.url.includes('direction=forward'),
    );
    hop1.flush({
      retention: makeRetention(),
      networks: ['J1939_CAN'],
      items: [makeQueryItem(300, 300)],
      has_more: true,
      scan_limited: true,
      cursor_seq: 1_500,
      scanned_chunks: 2,
      skipped_chunks: 1,
      total_chunks_in_range: 4,
      requested_evicted: false,
    });
    await settle();

    expect(byId('can-scan-progress')).not.toBeNull();
    expect(text('can-scan-progress')).toContain('2 / 4');

    const hop2 = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-long/can/frames') &&
        r.url.includes('after_seq=1500') &&
        r.url.includes('direction=forward'),
    );
    byId('can-scan-cancel')?.click();
    await settle();
    expect(hop2.cancelled).toBe(true);
    expect(byId('can-scan-progress')).toBeNull();

    // Return to live tail restores live WS rows cleanly
    byId('can-return-live-tail')?.click();
    await settle();
    expect(byId('can-paused-banner')).toBeNull();
    expect(rows().map((r) => r.getAttribute('data-seq'))).toEqual(['4999', '5000']);
  });

  it('preserves active UI filter on live->scrollback Load earlier and refreshes density buckets when clearing filter in live mode', async () => {
    startRun('run-filter-scroll');
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    httpMock.expectOne('api/runs/run-filter-scroll/can/summary').flush({
      format: 1,
      retention: makeRetention(),
      networks: [
        {
          name: 'J1939_CAN',
          total_frames: 5_000,
          dropped_frames: 200,
          untimed_dropped: 0,
          dropped_from_ns: 0,
          dropped_before_ns: 200_000_000,
          dropped_from_ms: 0,
          dropped_before_ms: 200,
        },
      ],
    });
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-filter-scroll/can/buckets'))
      .flush({
        retention: makeRetention(),
        from_ns: 200_000_000,
        to_ns: 5_000_000_000,
        from_ms: 200,
        to_ms: 5_000,
        buckets: [
          {
            from_ns: 200_000_000,
            to_ns: 5_000_000_000,
            from_ms: 200,
            to_ms: 5_000,
            count: 4_800,
            first_seq: 201,
            last_seq: 5_000,
          },
        ],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    await settle();

    // Select bus filter in live mode and immediately click Load earlier (before debounce fires)
    const busSelect = byId('filter-bus') as HTMLSelectElement;
    busSelect.value = 'J1939_CAN';
    busSelect.dispatchEvent(new Event('change'));
    await settle();

    byId('can-load-earlier')?.click();
    await settle();

    const olderReq = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-filter-scroll/can/frames') &&
        r.url.includes('network=J1939_CAN') &&
        r.url.includes('before_seq=4999') &&
        r.url.includes('direction=backward'),
    );
    olderReq.flush({
      retention: makeRetention(),
      networks: ['J1939_CAN'],
      items: [makeQueryItem(4_998, 4_998)],
      has_more: true,
      scan_limited: false,
      cursor_seq: 4_998,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 4,
      requested_evicted: false,
    });
    await settle();
    expect(rows().map((r) => r.getAttribute('data-seq'))).toEqual(['4998', '4999', '5000']);

    // Return to live tail, then clear filter -> refreshes density bar buckets back to unfiltered
    byId('can-return-live-tail')?.click();
    await settle();
    expect(byId('can-paused-banner')).toBeNull();

    busSelect.value = '';
    busSelect.dispatchEvent(new Event('change'));
    await settle();

    const refreshBuckets = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-filter-scroll/can/buckets') && !r.url.includes('network='),
    );
    refreshBuckets.flush({
      retention: makeRetention(),
      from_ns: 200_000_000,
      to_ns: 5_000_000_000,
      from_ms: 200,
      to_ms: 5_000,
      buckets: [
        {
          from_ns: 200_000_000,
          to_ns: 5_000_000_000,
          from_ms: 200,
          to_ms: 5_000,
          count: 4_800,
          first_seq: 201,
          last_seq: 5_000,
        },
      ],
      approximate: false,
      complete: true,
      cursor_seq: null,
    });
    await settle();
  });
});

describe('CanPage WS SSOT ring_log_backed, server .canlog replay (>20k Latest), and watchManual lifecycle', () => {
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let queryParams$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let fixture: ComponentFixture<CanPage>;

  beforeEach(async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    queryParams$ = new BehaviorSubject(convertToParamMap({}));
    const activatedRouteStub = {
      queryParamMap: queryParams$.asObservable(),
      get snapshot() {
        return { queryParamMap: queryParams$.value };
      },
    };
    await TestBed.configureTestingModule({
      imports: [CanPage],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: activatedRouteStub },
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    }).compileComponents();
    httpMock = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(CanPage);
    TestBed.tick();
  });

  afterEach(() => {
    httpMock.match(
      (req) =>
        req.url === 'api/app' ||
        req.url === 'api/can-codecs' ||
        req.url === 'api/can-codecs/decode-batch' ||
        req.url.startsWith('api/runs/'),
    );
    httpMock.verify();
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const byId = (testId: string) => el().querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const text = (testId: string) => byId(testId)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const rows = () => [...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-row"]')];
  const latestRows = () => [
    ...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-latest-row"]'),
  ];
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
  };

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

describe('buildCanServerQueryPlan & CAN search semantics', () => {
  const baseCriteria = (overrides: Partial<CanSearchCriteria> = {}): CanSearchCriteria => ({
    mode: 'raw',
    bus: '',
    format: 'all',
    canId: '',
    j1939Src: '',
    j1939DestMode: 'all',
    j1939DestAddr: '',
    j1939Pgn: '',
    data: '',
    ...overrides,
  });

  const makeFrame = (id: number, extended: boolean) =>
    createLazyCanFrame(
      {
        seq: 1,
        atMs: 10,
        deltaMs: null,
        netIdx: 0,
        id,
        flags: extended ? CAN_FLAG_EXTENDED : 0,
        dlc: 2,
        dataHex: '1122',
      },
      ['CAN0'],
    );

  it('never passes excluding server can_ids for mixed STD/EXT or leading-zero Raw queries', () => {
    // Raw Format=All "123" matches both STD 0x123 and EXT 0x01234567 -> pushes down can_id_prefix
    expect(buildCanServerQueryPlan(baseCriteria({ canId: '123' }))).toEqual({
      params: { can_id_prefix: '123' },
      hasClientOnlyFilter: false,
      unsatisfiable: false,
    });
    expect(matchesRawCanId(makeFrame(0x123, false), '123')).toBe(true);
    expect(matchesRawCanId(makeFrame(0x01234567, true), '123')).toBe(true);

    // Leading zeros in Format=All / EXT push down can_id_prefix (never exact can_ids)
    for (const q of ['0123', '00123', '0x0123']) {
      expect(buildCanServerQueryPlan(baseCriteria({ canId: q }))).toEqual({
        params: { can_id_prefix: q },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });
      expect(buildCanServerQueryPlan(baseCriteria({ format: 'ext', canId: q }))).toEqual({
        params: { extended: true, can_id_prefix: q },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });
    }
    expect(matchesRawCanId(makeFrame(0x123, false), '0123')).toBe(true);
    expect(matchesRawCanId(makeFrame(0x01234567, true), '0123')).toBe(true);
    expect(matchesRawCanId(makeFrame(0x00123456, true), '0123')).toBe(false);
    expect(matchesRawCanId(makeFrame(0x00123456, true), '00123')).toBe(true);
    expect(matchesRawCanId(makeFrame(0x01234567, true), '00123')).toBe(false);

    // Format=STD with >=3 hex digits <= 0x7FF is exact -> safe to pass can_ids
    for (const q of ['123', '0123', '00123']) {
      expect(buildCanServerQueryPlan(baseCriteria({ format: 'std', canId: q }))).toEqual({
        params: { extended: false, can_ids: [0x123] },
        hasClientOnlyFilter: false,
        unsatisfiable: false,
      });
    }
    // Format=STD with 2-digit prefix pushes down can_id_prefix (never exact can_ids)
    expect(buildCanServerQueryPlan(baseCriteria({ format: 'std', canId: '12' }))).toEqual({
      params: { extended: false, can_id_prefix: '12' },
      hasClientOnlyFilter: false,
      unsatisfiable: false,
    });

    // Exact 8-digit 29-bit hex (including leading zeros) is exact in both all and ext modes
    expect(buildCanServerQueryPlan(baseCriteria({ canId: '01234567' }))).toEqual({
      params: { can_ids: [0x01234567] },
      hasClientOnlyFilter: false,
      unsatisfiable: false,
    });
    expect(buildCanServerQueryPlan(baseCriteria({ canId: '00000123' }))).toEqual({
      params: { can_ids: [0x123] },
      hasClientOnlyFilter: false,
      unsatisfiable: false,
    });

    // Invalid / out-of-range exact queries are marked unsatisfiable
    expect(buildCanServerQueryPlan(baseCriteria({ canId: 'XYZ' })).unsatisfiable).toBe(true);
    expect(
      buildCanServerQueryPlan(baseCriteria({ format: 'std', canId: '800' })).unsatisfiable,
    ).toBe(true);
    expect(buildCanServerQueryPlan(baseCriteria({ canId: '20000000' })).unsatisfiable).toBe(true);
  });

  it('never passes excluding server pgns across all 262,144 valid 18-bit J1939 PGNs', () => {
    // 4-digit queries starting with 1..3 (e.g. "1F00", "2ABC", "3FFF") can match 5-digit PGNs -> omit pgns
    for (const q of ['1F00', '2ABC', '3FFF', 'F00']) {
      const plan = buildCanServerQueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn: q }));
      expect(plan.params).toEqual({ extended: true });
      expect(plan.hasClientOnlyFilter).toBe(true);
      expect(plan.unsatisfiable).toBe(false);
    }

    // 4-digit queries starting with 0 or 4..F and 5+ digit valid queries are exact -> safe to pass pgns
    const exactQueries: [string, number][] = [
      ['00EE', 0x00ee],
      ['01F0', 0x01f0],
      ['F004', 0xf004],
      ['01F00', 0x1f00],
      ['1F004', 0x1f004],
    ];
    for (const [q, expectedPgn] of exactQueries) {
      const plan = buildCanServerQueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn: q }));
      expect(plan.params).toEqual({ extended: true, pgns: [expectedPgn] });
      expect(plan.hasClientOnlyFilter).toBe(false);
      expect(plan.unsatisfiable).toBe(false);

      // Exhaustively prove across every valid 18-bit PGN (0x00000..0x3FFFF) that NO other PGN matches!
      const mismatches: number[] = [];
      for (let pgn = 0; pgn <= 0x3ffff; pgn++) {
        const pgnHex = `0x${pgn.toString(16).toUpperCase().padStart(4, '0')}`;
        if (matchesJ1939Pgn(pgn, pgnHex, q) !== (pgn === expectedPgn)) {
          mismatches.push(pgn);
        }
      }
      expect(mismatches).toEqual([]);
    }

    // Verify decodeJ1939Id + matchesJ1939Pgn on 0x0DF00400 (PGN 0x1F004)
    const decoded = decodeJ1939Id(0x0df00400);
    expect(decoded.pgn).toBe(0x1f004);
    expect(matchesJ1939Pgn(decoded.pgn, decoded.pgnHex, '1F00')).toBe(true);
    expect(matchesJ1939Pgn(decoded.pgn, decoded.pgnHex, '01F00')).toBe(false);
    expect(matchesJ1939Pgn(decoded.pgn, decoded.pgnHex, '1F004')).toBe(true);

    // Verify buildCanJ1939QueryPlan forwards pgn_prefix, da_kind, sa, da, and catches unsatisfiable inputs
    expect(
      buildCanJ1939QueryPlan(
        baseCriteria({
          mode: 'j1939',
          bus: 'CAN1',
          j1939Src: '0x21',
          j1939DestMode: 'global',
          j1939Pgn: 'FEC',
        }),
      ),
    ).toEqual({
      params: { networks: ['CAN1'], sas: [0x21], da_kind: 'global', pgn_prefix: 'FEC' },
      hasClientOnlyFilter: false,
      unsatisfiable: false,
    });
    expect(
      buildCanJ1939QueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn: 'ZZZZ' })).unsatisfiable,
    ).toBe(true);
    expect(
      buildCanJ1939QueryPlan(baseCriteria({ mode: 'j1939', j1939Pgn: '40000' })).unsatisfiable,
    ).toBe(true);
  });
});

describe('CanPage J1939 reconstructed 1-message=1-row Trace, detail inspector, jump-to-Raw & degraded modes', () => {
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let queryParams$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let fixture: ComponentFixture<CanPage>;

  beforeEach(async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    queryParams$ = new BehaviorSubject(convertToParamMap({}));
    const activatedRouteStub = {
      queryParamMap: queryParams$.asObservable(),
      get snapshot() {
        return { queryParamMap: queryParams$.value };
      },
    };
    await TestBed.configureTestingModule({
      imports: [CanPage],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: activatedRouteStub },
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    }).compileComponents();
    httpMock = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(CanPage);
    TestBed.tick();
  });

  afterEach(() => {
    httpMock.match(
      (req) =>
        req.url === 'api/app' ||
        req.url === 'api/can-codecs' ||
        req.url === 'api/can-codecs/decode-batch' ||
        req.url.startsWith('api/runs/'),
    );
    httpMock.verify();
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const byId = (testId: string) => el().querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const allById = (testId: string) => [
    ...el().querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
  ];
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
  };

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

describe('CanPage CAN/J1939 signal codecs & inspector decode', () => {
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let fixture: ComponentFixture<CanPage>;
  let queryParams$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  beforeEach(async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    queryParams$ = new BehaviorSubject(convertToParamMap({}));
    const activatedRoute = {
      queryParamMap: queryParams$.asObservable(),
      get snapshot() {
        return { queryParamMap: queryParams$.value };
      },
    };
    await TestBed.configureTestingModule({
      imports: [CanPage],
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: ActivatedRoute, useValue: activatedRoute },
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    }).compileComponents();
    httpMock = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(CanPage);
    TestBed.tick();
  });

  afterEach(() => {
    httpMock.match(
      (req) =>
        req.url === 'api/app' ||
        req.url === 'api/can-codecs' ||
        req.url === 'api/can-codecs/decode-batch' ||
        req.url.startsWith('api/runs/'),
    );
    httpMock.verify();
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
    el().querySelector<T>(`[data-testid="${id}"]`);
  const rows = () => [...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-row"]')];
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
  };

  function makeSession(runId: string, ringLogBacked = false) {
    const ok = { ok: true, reason: null, message: null, caution: null };
    return {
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
        networks: ['CAN1', 'CAN2'],
        total_frames: 2,
        kept_frames: 2,
        oldest_seq: 1,
        latest_seq: 2,
        ring_log_backed: ringLogBacked,
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      },
    };
  }

  function sendHello(runId = 'run-1', ringLogBacked = false) {
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: makeSession(runId, ringLogBacked),
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: runId, last_seq: 1 });
  }

  function sendFrames(
    frames: [number, number | null, number, number, number, number, string][],
    runId = 'run-1',
  ) {
    fake.last().send({
      type: 'can_frames',
      run_id: runId,
      networks: ['CAN1', 'CAN2'],
      frames,
      latest_seq: frames.at(-1)?.[0] ?? 0,
      client_dropped: 0,
      has_more: false,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    });
  }

  function codecListPayload(
    items: {
      id: string;
      network: string;
      filename: string;
      format: 'yaml' | 'dbc' | 'json';
      source_kind: 'file' | 'text';
      file: string | null;
      origin?: 'config' | 'user';
      message_count: number;
      raw_count: number;
      j1939_count: number;
    }[],
    available = true,
    reason: string | null = null,
    syncWarnings: { network: string; file: string; code: string; message: string }[] = [],
  ) {
    const networks: Record<string, typeof items> = {};
    for (const item of items) {
      networks[item.network] = [...(networks[item.network] ?? []), item];
    }
    return {
      codec_revision: items.length > 0 ? 1 : 0,
      instance: 'inst-1',
      available,
      reason,
      networks,
      items,
      sync_warnings: syncWarnings,
    };
  }

  it('fetches codecs on init, skips decode when bus has no codec, and immediately re-decodes after registering', async () => {
    const initList = httpMock.expectOne('api/can-codecs');
    initList.flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-1');
    sendFrames([
      [1, 10, 0, 0x123, 0, 8, 'FFFFFFFFFFFFFFFF'],
      [2, 20, 1, 0x456, 0, 2, '1122'],
    ]);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    // Selecting a frame on CAN1 with no codec registered must NOT fire POST api/can-codecs/decode
    rows()[0].click();
    await settle();
    httpMock.expectNone('api/can-codecs/decode');
    expect(byId('inspector-signals-empty')?.textContent).toContain('CAN1');

    // Open codec panel and register a YAML codec on CAN1
    byId('can-codec-toggle')!.click();
    await settle();
    expect(byId('can-codec-panel')).not.toBeNull();

    const netInput = byId<HTMLInputElement>('can-codec-network')!;
    netInput.value = 'CAN1';
    netInput.dispatchEvent(new Event('input'));
    const pathInput = byId<HTMLInputElement>('can-codec-path-input')!;
    pathInput.value = 'codecs/powertrain.yaml';
    pathInput.dispatchEvent(new Event('input'));
    await settle();

    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await settle();

    const regReq = httpMock.expectOne('api/can-codecs/register');
    expect(regReq.request.body).toEqual({ network: 'CAN1', file: 'codecs/powertrain.yaml' });
    const codec1 = {
      id: 'codec-1',
      network: 'CAN1',
      filename: 'codecs/powertrain.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'codecs/powertrain.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    regReq.flush({ instance: 'inst-1', codec: codec1, warnings: [] });
    await settle();

    const refreshList = httpMock.expectOne('api/can-codecs');
    refreshList.flush(codecListPayload([codec1]));
    await settle();

    // Already-selected CAN1 frame re-decodes immediately after codec registration
    const decodeReq = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeReq.request.body).toEqual({
      kind: 'raw',
      network: 'CAN1',
      can_id: 0x123,
      extended: false,
      rtr: false,
      data: 'FFFFFFFFFFFFFFFF',
    });
    decodeReq.flush({
      kind: 'raw',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-1',
      filename: 'codecs/powertrain.yaml',
      definition: {
        name: 'PowertrainFrame',
        comment: '',
        match_kind: 'raw',
        pgn: null,
        pgn_hex: null,
        can_id: 0x123,
        can_id_hex: '0x123',
        extended: false,
        sa: null,
        da: null,
        length: 8,
      },
      payload_length: 8,
      expected_length: 8,
      reason: null,
      signals: [
        {
          name: 'U64Counter',
          state: 'valid',
          raw: '18446744073709551615',
          raw_hex: '0xFFFFFFFFFFFFFFFF',
          physical: null,
          unit: '',
          enum_name: null,
          special_name: null,
          spn: null,
          start_bit: 0,
          length: 64,
          byte_order: 'little',
          signed: false,
          scale: 1,
          offset: 0,
          raw_min: '0',
          raw_max: '18446744073709551615',
          comment: '',
        },
      ],
    });
    await settle();

    expect(byId('inspector-signals-definition')?.textContent).toContain('PowertrainFrame');
    expect(byId('inspector-signal-raw')?.textContent).toContain('18446744073709551615');
    expect(byId('inspector-signal-raw')?.textContent).toContain('0xFFFFFFFFFFFFFFFF');

    // Selecting CAN2 frame (no codec on CAN2) skips decode
    rows()[1].click();
    await settle();
    httpMock.expectNone('api/can-codecs/decode');
    expect(byId('inspector-signals-empty')?.textContent).toContain('CAN2');

    // Unregistering codec-1 refreshes list
    byId<HTMLButtonElement>('can-codec-unregister')!.click();
    await settle();
    const unregReq = httpMock.expectOne('api/can-codecs/unregister');
    expect(unregReq.request.body).toEqual({ id: 'codec-1' });
    unregReq.flush({ instance: 'inst-1', removed_ids: ['codec-1'] });
    await settle();
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    await settle();
    expect(el().querySelectorAll('[data-testid="can-codec-item"]').length).toBe(0);
  });

  it('surfaces Q8 409 codec-conflict and Q4 422 multiplexing-unsupported details in the codec panel', async () => {
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();
    sendHello('run-1');
    await settle();

    byId('can-codec-toggle')!.click();
    await settle();

    const netInput = byId<HTMLInputElement>('can-codec-network')!;
    netInput.value = 'CAN1';
    netInput.dispatchEvent(new Event('input'));
    const pathInput = byId<HTMLInputElement>('can-codec-path-input')!;
    pathInput.value = 'codecs/dup.yaml';
    pathInput.dispatchEvent(new Event('input'));
    await settle();

    // 409 codec-conflict
    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await settle();
    httpMock.expectOne('api/can-codecs/register').flush(
      {
        error: {
          code: 'codec-conflict',
          message: 'overlapping definitions',
          detail: {
            conflicts: [
              {
                network: 'CAN1',
                existing_id: 'codec-1',
                existing_file: 'a.dbc',
                existing_definition: 'EEC1',
                incoming_file: 'dup.yaml',
                incoming_definition: 'EngineCtrl',
                reason: 'duplicate PGN 0xF004',
              },
            ],
          },
        },
      },
      { status: 409, statusText: 'Conflict' },
    );
    await settle();

    const conflictBox = byId('can-codec-conflict-list');
    expect(conflictBox).not.toBeNull();
    expect(conflictBox?.textContent).toContain('a.dbc');
    expect(conflictBox?.textContent).toContain('EEC1');
    expect(conflictBox?.textContent).toContain('dup.yaml');
    expect(conflictBox?.textContent).toContain('EngineCtrl');

    // 422 invalid-codec (multiplexing-unsupported)
    pathInput.value = 'codecs/mux.dbc';
    pathInput.dispatchEvent(new Event('input'));
    await settle();
    byId<HTMLButtonElement>('can-codec-register-btn')!.click();
    await settle();
    httpMock.expectOne('api/can-codecs/register').flush(
      {
        error: {
          code: 'invalid-codec',
          message: 'DBC multiplexing is unsupported',
          detail: {
            reason: 'multiplexing-unsupported',
            filename: 'mux.dbc',
            message_name: 'MuxMessage',
            signal_name: 'MuxSwitch',
            line: 27,
          },
        },
      },
      { status: 422, statusText: 'Unprocessable Content' },
    );
    await settle();

    const muxBox = byId('can-codec-multiplex-error');
    expect(muxBox).not.toBeNull();
    expect(muxBox?.textContent).toContain('mux.dbc');
    expect(muxBox?.textContent).toContain('MuxMessage');
    expect(muxBox?.textContent).toContain('27');
  });

  it('aborts in-flight decode on selection change and Run switch, discarding stale responses', async () => {
    const codec1 = {
      id: 'codec-1',
      network: 'CAN1',
      filename: 'veh.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'veh.yaml',
      message_count: 2,
      raw_count: 2,
      j1939_count: 0,
    };
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([codec1]));
    fake.last().open();
    sendHello('run-1');
    sendFrames([
      [1, 10, 0, 0x100, 0, 2, '0102'],
      [2, 20, 0, 0x200, 0, 2, '0304'],
    ]);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    // Select first frame -> decode #1 in flight
    rows()[0].click();
    await settle();
    const decode1 = httpMock.expectOne('api/can-codecs/decode');
    expect(decode1.request.body.can_id).toBe(0x100);
    expect(byId('inspector-signals-loading')).not.toBeNull();

    // Switch selection to second frame -> decode #1 aborted, decode #2 started
    rows()[1].click();
    await settle();
    expect(decode1.cancelled).toBe(true);
    const decode2 = httpMock.expectOne('api/can-codecs/decode');
    expect(decode2.request.body.can_id).toBe(0x200);

    // Switch Run (activeSourceKey changes) -> decode #2 aborted and inspector closed
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().send({
      type: 'session',
      stream_seq: 3,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      session: makeSession('run-2'),
    });
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();
    expect(decode2.cancelled).toBe(true);
    expect(byId('can-inspector')).toBeNull();
  });

  it('decodes complete reconstructed J1939 messages and suppresses decode for incomplete TP transfers', async () => {
    const codec1 = {
      id: 'codec-j1',
      network: 'CAN1',
      filename: 'j1939.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'j1939.yaml',
      message_count: 2,
      raw_count: 0,
      j1939_count: 2,
    };
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([codec1]));
    fake.last().open();
    sendHello('run-j1939', true);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    const retention = {
      available: true,
      recording: true,
      closed: false,
      clean_close: false,
      max_bytes: 1024,
      retained_bytes: 256,
      chunk_count: 1,
      total_frames: 4,
      retained_frames: 4,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 40_000_000,
      oldest_ms: 1,
      latest_ms: 40,
    };
    for (const r of httpMock.match('api/runs/run-j1939/can/summary')) {
      r.flush({ format: 1, retention, networks: [{ name: 'CAN1', frames: 4, unique_ids: 2 }] });
    }
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-j1939/can/buckets'))) {
      r.flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 40_000_000,
        from_ms: 1,
        to_ms: 40,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    await settle();

    // Switch to J1939 mode
    byId('mode-j1939')!.click();
    await settle();

    const completeMsg = {
      seq: 1,
      first_seq: 1,
      last_seq: 2,
      at_ns: 20_000_000,
      at_ms: 20,
      started_at_ns: 10_000_000,
      started_at_ms: 10,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'CAN1',
      transport: 'bam' as const,
      status: 'complete' as const,
      abort_reason: 0,
      priority: 6,
      pgn: 0xfeca,
      pgn_hex: '0xFECA',
      pdu1: false,
      sa: 0x00,
      sa_hex: '0x00',
      da: 0xff,
      da_hex: '0xFF',
      da_kind: 'global' as const,
      length: 10,
      expected_length: 10,
      packets_expected: 2,
      packets_received: 2,
      frame_count: 3,
      retransmit_count: 0,
      conflicting_packets: 0,
      data: '0102030405060708090A',
    };
    const incompleteMsg = {
      ...completeMsg,
      seq: 2,
      status: 'in_progress' as const,
      length: 0,
      packets_received: 1,
      data: '',
    };

    const jReq = httpMock.expectOne((r) =>
      r.url.startsWith('api/runs/run-j1939/can/j1939/messages'),
    );
    jReq.flush({
      retention,
      networks: ['CAN1'],
      items: [completeMsg, incompleteMsg],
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

    // Click complete J1939 message -> fires decode with kind: 'j1939'
    rows()[0].click();
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-j1939/can/j1939/messages/1'),
    )) {
      r.flush({
        retention,
        networks: ['CAN1'],
        found: true,
        evicted: false,
        partial_frames_evicted: false,
        message: completeMsg,
        frames: [],
      });
    }
    const decJ1939 = httpMock.expectOne('api/can-codecs/decode');
    expect(decJ1939.request.body).toEqual({
      kind: 'j1939',
      network: 'CAN1',
      pgn: 0xfeca,
      sa: 0x00,
      da: 0xff,
      transport: 'bam',
      status: 'complete',
      expected_length: 10,
      data: '0102030405060708090A',
    });
    decJ1939.flush({
      kind: 'j1939',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: 'complete',
      source_id: 'codec-j1',
      filename: 'j1939.yaml',
      definition: {
        name: 'DM1',
        comment: '',
        match_kind: 'j1939',
        pgn: 0xfeca,
        pgn_hex: '0xFECA',
        can_id: null,
        can_id_hex: null,
        extended: null,
        sa: 0,
        da: 0xff,
        length: 10,
      },
      payload_length: 10,
      expected_length: 10,
      reason: null,
      signals: [
        {
          name: 'LampStatus',
          state: 'valid',
          raw: '1',
          raw_hex: '0x01',
          physical: 1,
          unit: '',
          enum_name: 'On',
          special_name: null,
          spn: 1213,
          start_bit: 0,
          length: 2,
          byte_order: 'little',
          signed: false,
          scale: 1,
          offset: 0,
          raw_min: '0',
          raw_max: '3',
          comment: '',
        },
      ],
    });
    await settle();
    expect(byId('inspector-signals-definition')?.textContent).toContain('DM1');
    expect(byId('inspector-signal-physical')?.textContent).toContain('On');

    // Click in_progress J1939 message -> MUST NOT fire decode and MUST render transfer-incomplete only
    rows()[1].click();
    await settle();
    for (const r of httpMock.match((req) =>
      req.url.startsWith('api/runs/run-j1939/can/j1939/messages/2'),
    )) {
      r.flush({
        retention,
        networks: ['CAN1'],
        found: true,
        evicted: false,
        partial_frames_evicted: false,
        message: incompleteMsg,
        frames: [],
      });
    }
    httpMock.expectNone('api/can-codecs/decode');
    expect(byId('inspector-signals-transfer-incomplete')).not.toBeNull();
    expect(byId('inspector-signals-table')).toBeNull();
  });

  it('decodes Raw frames in local .timeline.json degraded view', async () => {
    const codec1 = {
      id: 'codec-r1',
      network: 'CAN1',
      filename: 'local.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'local.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([codec1]));
    fake.last().open();
    sendHello('run-1');
    await settle();

    // Load a local .timeline.json file (degraded inline view)
    const timelineJson = JSON.stringify({
      vehicle_sil_timeline: 2,
      file: 'demo.yaml',
      recorded_to_ms: 50,
      variables: [],
      steps: [],
      series: [],
      limits: { dropped: [], can_dropped: [] },
      can_frames: [
        {
          at_ms: 15,
          network: 'CAN1',
          id: 0x0cf00400,
          extended: true,
          dlc: 8,
          data: '000000E02E000000',
        },
      ],
    });
    const file = new File([timelineJson], 'demo.timeline.json', { type: 'application/json' });
    const comp = fixture.componentInstance as unknown as {
      onFileSelected(ev: Event): Promise<void>;
    };
    await comp.onFileSelected({
      target: { files: [file], value: 'demo.timeline.json' } as unknown as HTMLInputElement,
    } as unknown as Event);
    await settle();

    // Codec toggle remains available in replay mode
    expect(byId('can-codec-toggle')).not.toBeNull();

    rows()[0].click();
    await settle();

    const decReq = httpMock.expectOne('api/can-codecs/decode');
    expect(decReq.request.body).toEqual({
      kind: 'raw',
      network: 'CAN1',
      can_id: 0x0cf00400,
      extended: true,
      rtr: false,
      data: '000000E02E000000',
    });
    decReq.flush({
      kind: 'raw',
      network: 'CAN1',
      matched: true,
      status: 'decoded',
      transfer_status: null,
      source_id: 'codec-r1',
      filename: 'local.yaml',
      definition: {
        name: 'EEC1',
        comment: '',
        match_kind: 'raw',
        pgn: 0xf004,
        pgn_hex: '0xF004',
        can_id: 0x0cf00400,
        can_id_hex: '0x0CF00400',
        extended: true,
        sa: 0,
        da: null,
        length: 8,
      },
      payload_length: 8,
      expected_length: 8,
      reason: null,
      signals: [
        {
          name: 'EngineSpeed',
          state: 'valid',
          raw: '12000',
          raw_hex: '0x2EE0',
          physical: 1500,
          unit: 'rpm',
          enum_name: null,
          special_name: null,
          spn: 190,
          start_bit: 24,
          length: 16,
          byte_order: 'little',
          signed: false,
          scale: 0.125,
          offset: 0,
          raw_min: '0',
          raw_max: '65535',
          comment: '',
        },
      ],
    });
    await settle();

    expect(byId('inspector-signals-definition')?.textContent).toContain('EEC1');
    expect(byId('inspector-signal-physical')?.textContent).toContain('1500 rpm');
  });

  it('preserves inspector decodeError when decodeCanRow returns 503 codec-unavailable', async () => {
    const codec1 = {
      id: 'codec-u1',
      network: 'CAN1',
      filename: 'veh.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      file: 'veh.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    httpMock.expectOne('api/can-codecs').flush(codecListPayload([codec1]));
    fake.last().open();
    sendHello('run-1');
    sendFrames([
      [1, 10, 0, 0x100, 0, 2, '0102'],
      [2, 20, 1, 0x200, 0, 2, '0304'],
    ]);
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    // Select CAN1 frame -> decode returns 503 codec-unavailable
    rows()[0].click();
    await settle();
    httpMock.expectOne('api/can-codecs/decode').flush(
      {
        error: {
          code: 'codec-unavailable',
          message: 'CAN signal codec native library is unavailable',
        },
      },
      { status: 503, statusText: 'Service Unavailable' },
    );
    await settle();

    // Even though codecsAvailable flipped to false, decodeError must stay visible in inspector!
    expect(byId('inspector-signals-error')?.textContent).toContain(
      'CAN signal codec native library is unavailable',
    );
    expect(byId('inspector-signals-empty')).toBeNull();

    // Switching to CAN2 (0 codecs registered) clears the CAN1 decode error and shows empty state
    rows()[1].click();
    await settle();
    httpMock.expectNone('api/can-codecs/decode');
    expect(byId('inspector-signals-error')).toBeNull();
    expect(byId('inspector-signals-empty')?.textContent).toContain('CAN2');
  });

  it('gates ASC export across live, ended .canlog, external monitor, inline timeline, and server replay, and enforces J1939 filter carryover guard', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 2048,
      chunk_count: 1,
      total_frames: 4,
      retained_frames: 4,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 10_000_000,
      oldest_ms: 1,
      latest_ms: 10,
    };

    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();

    // 1. Live running run -> ASC export toggle MUST be disabled with clear reason
    sendHello('run-live', true);
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-live/can/'))) {
      r.flush({
        format: 1,
        retention: { ...retention, recording: true, closed: false },
        networks: [],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 10_000_000,
        from_ms: 1,
        to_ms: 10,
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    await settle();
    const toggleBtn = byId<HTMLButtonElement>('can-export-toggle')!;
    expect(toggleBtn.disabled).toBe(false);
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');
    expect(toggleBtn.title.length).toBeGreaterThan(0);
    toggleBtn.click();
    await settle();
    expect(byId('can-export-panel')).toBeNull();

    // 2. Run ends with saved .canlog (timeline_url matches run_id) -> enabled!
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().send({
      type: 'session',
      stream_seq: 3,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      session: {
        ...makeSession('run-live', true),
        state: 'ended',
        phase: 'ended',
        timeline_url: 'api/timeline/run-live',
        launcher: {
          mode: 'cold',
          pid: 1,
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
        can: { ...makeSession('run-live', true).can, state: 'ended' },
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-live/can/'))) {
      r.flush({
        format: 1,
        retention,
        networks: [],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 10_000_000,
        from_ms: 1,
        to_ms: 10,
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBeNull();

    // 3. External monitor -> disabled!
    fake.last().send({
      type: 'can_status',
      stream_seq: 4,
      run_id: 'can-monitor-1',
      can: {
        state: 'recording',
        reason: null,
        networks: ['CAN1'],
        total_frames: 1,
        kept_frames: 1,
        oldest_seq: 1,
        latest_seq: 1,
        dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
      },
      monitor: {
        id: 'can-monitor-1',
        registry_uri: 'silkit://127.0.0.1:8500',
        networks: ['CAN1'],
        participant_name: null,
        state: 'recording',
        error: null,
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');

    // 4. Inline timeline (no can_log) -> disabled!
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-inline' }));
    await settle();
    httpMock.expectOne('api/timeline/run-inline').flush({
      vehicle_sil_timeline: 2,
      run_id: 'run-inline',
      recorded_to_ms: 10,
      can_networks: ['CAN1'],
      can_frames: [{ at_ms: 1, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: 'AABB' }],
    });
    await settle();
    // Server probe returns format: null (inline only)
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-inline/can/'))) {
      r.flush({ format: null, retention: { ...retention, chunk_count: 0 }, networks: [] });
    }
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');

    // 5. Server .canlog replay in J1939 mode with active PGN/Src/Dest/Data filters -> enabled,
    //    carries over ONLY Bus filter, displays can-export-j1939-note, and posts clean request!
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-exp', mode: 'j1939' }));
    await settle();
    httpMock.expectOne('api/timeline/run-exp').flush({
      vehicle_sil_timeline: 2,
      run_id: 'run-exp',
      recorded_to_ms: 10,
      can_networks: ['CAN1', 'CAN2'],
      can_frames: [],
      can_log: { format: 1, ...retention },
    });
    await settle();
    httpMock.expectOne('api/runs/run-exp/can/summary').flush({
      format: 1,
      retention,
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
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-exp/can/'))) {
      r.flush({
        retention,
        networks: ['CAN1', 'CAN2'],
        items: [],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 10_000_000,
        from_ms: 1,
        to_ms: 10,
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

    expect(toggleBtn.getAttribute('aria-disabled')).toBeNull();

    // Apply Bus + J1939 PGN/Src/Dest/Data filters
    const busSel = byId<HTMLSelectElement>('filter-bus')!;
    busSel.value = 'CAN1';
    busSel.dispatchEvent(new Event('change'));
    const pgnInput = byId<HTMLInputElement>('filter-j1939-pgn')!;
    pgnInput.value = '0xF004';
    pgnInput.dispatchEvent(new Event('input'));
    const srcInput = byId<HTMLInputElement>('filter-j1939-src')!;
    srcInput.value = '0x10';
    srcInput.dispatchEvent(new Event('input'));
    const destSel = byId<HTMLSelectElement>('filter-j1939-dest-mode')!;
    destSel.value = 'specific';
    destSel.dispatchEvent(new Event('change'));
    await settle();
    const destAddr = byId<HTMLInputElement>('filter-j1939-dest-addr')!;
    destAddr.value = '0x21';
    destAddr.dispatchEvent(new Event('input'));
    const dataInput = byId<HTMLInputElement>('filter-data')!;
    dataInput.value = 'AABB';
    dataInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-exp/can/'))) {
      r.flush({
        retention,
        networks: ['CAN1', 'CAN2'],
        items: [],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 10_000_000,
        from_ms: 1,
        to_ms: 10,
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

    // Open ASC export panel -> J1939 notice visible, bus carried over, submit excludes J1939 filters
    toggleBtn.click();
    await settle();
    expect(byId('can-export-panel')).not.toBeNull();
    expect(byId('can-export-j1939-note')).not.toBeNull();
    expect(byId('can-export-j1939-note')?.getAttribute('data-j1939-filters-active')).toBe('true');

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    try {
      byId<HTMLButtonElement>('can-export-submit')!.click();
      await settle();

      const expReq = httpMock.expectOne('api/runs/run-exp/can/exports');
      expect(expReq.request.method).toBe('POST');
      expect(expReq.request.body).toEqual({
        format: 'asc',
        on_unsupported: 'error',
        networks: ['CAN1'],
      });
      expReq.flush({
        instance: 'inst-1',
        run_id: 'run-exp',
        export_id: 'exp-1',
        filename: 'run-exp.asc',
        size_bytes: 128,
        api_download_path: 'api/runs/run-exp/can/exports/exp-1',
        download_url: 'can-exports/tkt-1/run-exp.asc',
        scope: {
          format: 'asc',
          networks: ['CAN1'],
          can_ids: null,
          extended: null,
          rtr: null,
          fd: null,
          pgns: null,
          sas: null,
          das: null,
          da_kind: null,
          from_ns: null,
          to_ns: null,
          on_unsupported: 'error',
        },
        report: {
          format: 'asc',
          execution: {
            complete: true,
            matched_frames: 2,
            written_frames: 2,
            skipped_frames: 0,
            first_seq: 1,
            last_seq: 2,
            first_at_ns: 1_000_000,
            last_at_ns: 2_000_000,
          },
          source_gaps: {
            may_have_gaps: false,
            clean_close: true,
            requested_evicted: false,
            matching_networks_have_untimed_drops: false,
            matching_networks_untimed_dropped: 0,
            recording_dropped_frames: 0,
            recording_untimed_dropped: 0,
            affected_networks: [],
          },
          conversion: {
            has_value_or_frame_loss: false,
            value_losses: {},
            skipped_frames: 0,
            skipped_reasons: {},
            omitted_source_fields: ['seq'],
            assumed_target_defaults: ['header_epoch_date'],
            format_metadata: { channel_map: { '1': 'CAN1' } },
          },
        },
      });
      await settle();

      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(byId('can-export-written')?.textContent?.trim()).toBe('2');
      expect(byId('can-export-source-gaps-ok')).not.toBeNull();
      expect(byId('can-export-conversion-ok')).not.toBeNull();
    } finally {
      clickSpy.mockRestore();
    }
  });

  it('uses authoritative /can/summary for ended-run ASC export gating even when can_status omits max_bytes', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 67_108_864,
      retained_bytes: 2048,
      chunk_count: 1,
      total_frames: 4,
      retained_frames: 4,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 10_000_000,
      oldest_ms: 1,
      latest_ms: 10,
    };

    httpMock.expectOne('api/can-codecs').flush(codecListPayload([]));
    fake.last().open();

    // 1. Ended run where WS can_status omits max_bytes (ringLogBacked=false),
    //    but authoritative GET /can/summary confirms format=1 and retention.available=true -> ENABLED!
    const ok = { ok: true, reason: null, message: null, caution: null };
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: 'sim.yaml', reason: null, message: null },
      session: {
        ...makeSession('run-ended-no-max', false),
        state: 'ended',
        phase: 'ended',
        timeline_url: 'api/timeline/run-ended-no-max',
        launcher: {
          mode: 'cold',
          pid: 1,
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
        can: {
          ...makeSession('run-ended-no-max', false).can,
          state: 'ended',
          max_bytes: null,
        },
      },
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
      can_monitor: null,
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    // Before /can/summary resolves, toggle must remain disabled
    const toggleBtn = byId<HTMLButtonElement>('can-export-toggle')!;
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');

    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-ended-no-max/can/'))) {
      r.flush({
        format: 1,
        retention,
        networks: [],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 10_000_000,
        from_ms: 1,
        to_ms: 10,
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBeNull();

    // 2. Ended run whose WS can_status had max_bytes, but authoritative /can/summary returns format: null
    //    (inline-only timeline, no .canlog) -> stays DISABLED!
    fake.last().send({
      type: 'session',
      stream_seq: 2,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      session: {
        ...makeSession('run-ended-inline', true),
        state: 'ended',
        phase: 'ended',
        timeline_url: 'api/timeline/run-ended-inline',
        launcher: {
          mode: 'cold',
          pid: 2,
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
        can: { ...makeSession('run-ended-inline', true).can, state: 'ended' },
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();
    for (const r of httpMock.match((req) => req.url.startsWith('api/runs/run-ended-inline/can/'))) {
      r.flush({
        format: null,
        retention: { ...retention, available: false, chunk_count: 0 },
        networks: [],
        buckets: [],
        from_ns: 1_000_000,
        to_ns: 10_000_000,
        from_ms: 1,
        to_ms: 10,
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    }
    await settle();
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');
  });

  it('renders raw query error banner instead of 0 matching frames on HTTP 404/503 and recovers on retry (F-2)', async () => {
    const text = (id: string) => byId(id)?.textContent?.trim() ?? '';
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-raw-err' }));
    TestBed.tick();
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 4096,
      chunk_count: 1,
      total_frames: 6,
      retained_frames: 6,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 6,
      oldest_at_ns: 1_000_000,
      latest_at_ns: 6_000_000,
      oldest_ms: 1.0,
      latest_ms: 6.0,
    };
    const doc = {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 6,
      scenario: null,
      variables: [],
      steps: [],
      series: [],
      limits: { dropped: [] },
      can_log: { format: 1, ...retention },
      can_frames: [],
    };
    httpMock.expectOne('api/timeline/run-raw-err').flush(JSON.stringify(doc));
    await settle();
    httpMock.expectOne('api/runs/run-raw-err/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'CAN0',
          total_frames: 6,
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

    // Flush initial buckets + initial frames HTTP 503 failure (unfiltered) -> must render can-query-error, never blank or 0 matching
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-raw-err/can/buckets'))
      .flush({
        retention,
        from_ns: 1_000_000,
        to_ns: 6_000_000,
        from_ms: 1,
        to_ms: 6,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-raw-err/can/frames'))
      .flush(
        { error: { code: 'unavailable', message: 'storage temporarily unavailable' } },
        { status: 503, statusText: 'Service Unavailable' },
      );
    await settle();

    expect(byId('can-query-error')).not.toBeNull();
    expect(text('can-query-error')).toContain('storage temporarily unavailable');
    expect(byId('can-filtered-empty')).toBeNull();

    // Filter with HTTP 404 (keep-runs eviction) -> must STILL render can-query-error, NEVER can-filtered-empty ("Showing 0 of 6")
    const idInput = byId('filter-can-id') as HTMLInputElement;
    idInput.value = '0x18FF1000';
    idInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-raw-err/can/buckets'))) {
      if (!req.cancelled) {
        req.flush(
          { error: { code: 'not-found', message: 'evicted' } },
          { status: 404, statusText: 'Not Found' },
        );
      }
    }
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-raw-err/can/frames'))
      .flush(
        { error: { code: 'not-found', message: 'no CAN trace is available for run' } },
        { status: 404, statusText: 'Not Found' },
      );
    await settle();

    expect(byId('can-query-error')).not.toBeNull();
    expect(text('can-query-error')).toContain('no CAN trace is available');
    expect(byId('can-filtered-empty')).toBeNull();

    // Clicking Retry re-queries and clears error banner on success
    byId('can-query-retry')!.click();
    await settle();
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-raw-err/can/frames'))
      .flush({
        retention,
        networks: ['CAN0'],
        items: [
          {
            seq: 1,
            at_ns: 1_000_000,
            at_ms: 1,
            network: 'CAN0',
            id: 0x18ff1000,
            id_hex: '0x18FF1000',
            extended: true,
            dlc: 2,
            data: '0807',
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
    expect(byId('can-query-error')).toBeNull();
    expect(queryParams$).toBeTruthy();
  });

  it('preserves ?at= focus on Raw & J1939 filter changes and hides off-window nearest highlight (F-3)', async () => {
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-f3', at: '250' }));
    TestBed.tick();
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 16_384,
      chunk_count: 2,
      total_frames: 4602,
      retained_frames: 4602,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4602,
      oldest_at_ns: 0,
      latest_at_ns: 460_000_000_000,
      oldest_ms: 0,
      latest_ms: 460_000,
    };
    const doc = {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 460_000,
      scenario: null,
      variables: [],
      steps: [],
      series: [],
      limits: { dropped: [] },
      can_log: { format: 1, ...retention },
      can_frames: [],
    };
    const mkRaw = (seq: number, atMs: number) => ({
      seq,
      at_ns: atMs * 1_000_000,
      at_ms: atMs,
      network: 'J1939_CAN',
      id: 0x18ff1000,
      id_hex: '0x18FF1000',
      extended: true,
      dlc: 2,
      data: '0807',
      rtr: false,
      fd: false,
      j1939: null,
    });
    const mkJ1939 = (seq: number, atMs: number) => ({
      seq,
      first_seq: seq,
      last_seq: seq,
      at_ns: atMs * 1_000_000,
      at_ms: atMs,
      started_at_ns: atMs * 1_000_000,
      started_at_ms: atMs,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'J1939_CAN',
      transport: 'single' as const,
      status: 'complete' as const,
      abort_reason: 0,
      priority: 6,
      pgn: 0xff10,
      pgn_hex: '0xFF10',
      pdu1: false,
      sa: 0,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none' as const,
      length: 2,
      expected_length: 2,
      data: '0807',
      frame_count: 1,
      packets_expected: 1,
      packets_received: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
    });

    httpMock.expectOne('api/timeline/run-f3').flush(JSON.stringify(doc));
    await settle();
    httpMock.expectOne('api/runs/run-f3/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'J1939_CAN',
          total_frames: 4602,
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
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush({
          retention,
          from_ns: 0,
          to_ns: 460_000_000_000,
          from_ms: 0,
          to_ms: 460_000,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      } else {
        req.flush({
          retention,
          networks: ['J1939_CAN'],
          items: [mkRaw(4, 200), mkRaw(5, 300)],
          has_more: true,
          scan_limited: false,
          cursor_seq: 5,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
        });
      }
    }
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/frames'))) {
      req.flush({
        retention,
        networks: ['J1939_CAN'],
        items: [mkRaw(3, 100)],
        has_more: true,
        scan_limited: false,
        cursor_seq: 3,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
      });
    }
    await settle();

    // 1. Raw filter change (Format=EXT) MUST call jumpToTime(250) with from_ms=250 (NEVER tail queryLatest!)
    const fmt = byId('filter-format') as HTMLSelectElement;
    fmt.value = 'ext';
    fmt.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    const rawFilterFrames = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-f3/can/frames') &&
        r.url.includes('extended=true') &&
        r.url.includes('from_ms=250'),
    );
    // Simulate a server window far away (410_100..460_000 ms) with hasOlder=true to also verify off-window highlight guard
    rawFilterFrames.flush({
      retention,
      networks: ['J1939_CAN'],
      items: [mkRaw(4103, 410_100), mkRaw(4104, 410_200)],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 2,
      requested_evicted: false,
    });
    for (const bReq of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/buckets'))) {
      if (!bReq.cancelled) {
        bReq.flush({
          retention,
          from_ns: 0,
          to_ns: 460_000_000_000,
          from_ms: 0,
          to_ms: 460_000,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      }
    }
    await settle();
    for (const ctxReq of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/frames'))) {
      if (!ctxReq.cancelled) {
        ctxReq.flush({
          retention,
          networks: ['J1939_CAN'],
          items: [mkRaw(4102, 410_000)],
          has_more: true,
          scan_limited: false,
          cursor_seq: 4102,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
        });
      }
    }
    await settle();
    // Because focusAtMs=250 < first row 410_000 AND hasServerOlder=true, NO row gets data-focus-nearest!
    expect(rows().some((r) => r.getAttribute('data-focus-nearest') === 'true')).toBe(false);

    // 2. Switch to J1939 mode, flush initial jumpJ1939ToTime(250), then apply PGN filter -> MUST stay at from_ms=250!
    byId('mode-j1939')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/'))) {
      if (req.cancelled) continue;
      if (req.request.url.includes('/buckets')) {
        req.flush({
          retention,
          from_ns: 0,
          to_ns: 460_000_000_000,
          from_ms: 0,
          to_ms: 460_000,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      } else {
        req.flush({
          retention,
          networks: ['J1939_CAN'],
          items: [mkJ1939(5, 300)],
          has_more: true,
          scan_limited: false,
          cursor_at_ns: 300_000_000,
          cursor_seq: 5,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        });
      }
    }
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/j1939/'))) {
      if (req.cancelled) continue;
      req.flush({
        retention,
        networks: ['J1939_CAN'],
        items: [mkJ1939(4, 200)],
        has_more: true,
        scan_limited: false,
        cursor_at_ns: 200_000_000,
        cursor_seq: 4,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
      });
    }
    await settle();

    // Filter J1939 PGN while on same run -> MUST call jumpJ1939ToTime with from_ms=250 (NOT tail queryJ1939Latest!)
    const pgnInput = byId('filter-j1939-pgn') as HTMLInputElement;
    pgnInput.value = '0xFF10';
    pgnInput.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    const j1939FilterReq = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-f3/can/j1939/messages') &&
        r.url.includes('pgn_prefix=0xFF10') &&
        r.url.includes('from_ms=250'),
    );
    j1939FilterReq.flush({
      retention,
      networks: ['J1939_CAN'],
      items: [mkJ1939(5, 300)],
      has_more: true,
      scan_limited: false,
      cursor_at_ns: 300_000_000,
      cursor_seq: 5,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 2,
      requested_evicted: false,
      skipped_non_j1939_frames: 0,
    });
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/j1939/'))) {
      if (req.cancelled) continue;
      req.flush({
        retention,
        networks: ['J1939_CAN'],
        items: [mkJ1939(4, 200)],
        has_more: true,
        scan_limited: false,
        cursor_at_ns: 200_000_000,
        cursor_seq: 4,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
      });
    }
    await settle();
    // Control: focusAtMs=250 IS inside [200..300] -> nearest J1939 row IS highlighted!
    expect(el().querySelectorAll('[data-focus-nearest="true"]').length).toBeGreaterThan(0);
  });

  it('decodes single-frame J1939 rows with kind=j1939 in degraded trace & J1939 Latest while keeping TP/RTR/Raw as kind=raw (F-4)', async () => {
    // Register a J1939 codec on J1939_CAN
    for (const req of httpMock.match('api/can-codecs')) {
      req.flush(
        codecListPayload([
          {
            id: 'src-1',
            network: 'J1939_CAN',
            filename: 'engine_j1939.yaml',
            format: 'yaml',
            source_kind: 'file',
            file: 'engine_j1939.yaml',
            message_count: 1,
            raw_count: 0,
            j1939_count: 1,
          },
        ]),
      );
    }
    await settle();

    // Load a local inline .timeline.json with:
    //  - Single-frame J1939 PGN 0xFF10 (0x18FF1000)
    //  - TP.CM control frame PGN 0xEC00 (0x1CECFF00) -> control: must stay kind='raw'
    //  - RTR J1939 frame (0x18FF1100, rtr=true) -> control: must stay kind='raw'
    const localDoc = {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 30,
      scenario: null,
      variables: [],
      steps: [],
      series: [],
      limits: { dropped: [] },
      can_frames: [
        { at_ms: 10, network: 'J1939_CAN', id: 0x18ff1000, extended: true, dlc: 2, data: '0807' },
        {
          at_ms: 20,
          network: 'J1939_CAN',
          id: 0x1cecff00,
          extended: true,
          dlc: 8,
          data: '20090002FF10FF00',
        },
        {
          at_ms: 30,
          network: 'J1939_CAN',
          id: 0x18ff1100,
          extended: true,
          rtr: true,
          dlc: 0,
          data: '',
        },
      ],
    };
    const fileInput = byId('can-file-input') as HTMLInputElement;
    const file = new File([JSON.stringify(localDoc)], 'local.timeline.json', {
      type: 'application/json',
    });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    const comp = fixture.componentInstance as unknown as {
      onFileSelected(ev: Event): Promise<void>;
    };
    await comp.onFileSelected({ target: fileInput } as unknown as Event);
    await settle();

    // Switch to J1939 mode (degraded inline trace) and click PGN 0xFF10 row -> MUST send kind: 'j1939'
    byId('mode-j1939')!.click();
    await settle();
    rows()[0].click();
    await settle();

    const decodeJ1939Trace = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeJ1939Trace.request.body).toEqual({
      kind: 'j1939',
      network: 'J1939_CAN',
      pgn: 0xff10,
      sa: 0x00,
      da: null,
      transport: 'single',
      status: 'complete',
      expected_length: 2,
      data: '0807',
    });
    decodeJ1939Trace.flush({
      kind: 'j1939',
      network: 'J1939_CAN',
      matched: true,
      status: 'decoded',
      transfer_status: 'complete',
      source_id: 'src-1',
      filename: 'engine_j1939.yaml',
      definition: { name: 'EngineSpeed', pgn: 0xff10, length: 2 },
      payload_length: 2,
      expected_length: 2,
      reason: null,
      signals: [],
    });
    await settle();

    // Control 1: TP.CM (0xEC00) in J1939 mode stays kind: 'raw'
    rows()[1].click();
    await settle();
    const decodeTpCm = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeTpCm.request.body.kind).toBe('raw');
    decodeTpCm.flush({
      kind: 'raw',
      network: 'J1939_CAN',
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
    await settle();

    // Control 2: RTR frame in J1939 mode stays kind: 'raw'
    rows()[2].click();
    await settle();
    const decodeRtr = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeRtr.request.body.kind).toBe('raw');
    decodeRtr.flush({
      kind: 'raw',
      network: 'J1939_CAN',
      matched: false,
      status: 'unmatched',
      transfer_status: null,
      source_id: null,
      filename: null,
      definition: null,
      payload_length: 0,
      expected_length: null,
      reason: null,
      signals: [],
    });
    await settle();

    // J1939 Latest Values view -> selecting PGN 0xFF10 MUST send kind: 'j1939'
    byId('view-latest')!.click();
    await settle();
    const latestRows = [
      ...el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-latest-row"]'),
    ];
    latestRows[0].click();
    await settle();
    const decodeJ1939Latest = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeJ1939Latest.request.body).toMatchObject({
      kind: 'j1939',
      network: 'J1939_CAN',
      pgn: 0xff10,
      transport: 'single',
      status: 'complete',
      expected_length: 2,
    });
    decodeJ1939Latest.flush({
      kind: 'j1939',
      network: 'J1939_CAN',
      matched: true,
      status: 'decoded',
      transfer_status: 'complete',
      source_id: 'src-1',
      filename: 'engine_j1939.yaml',
      definition: { name: 'EngineSpeed', pgn: 0xff10, length: 2 },
      payload_length: 2,
      expected_length: 2,
      reason: null,
      signals: [],
    });
    await settle();

    // Control 3: Switching back to Raw mode re-decodes the selected frame as kind: 'raw'
    byId('mode-raw')!.click();
    await settle();
    const decodeRawMode = httpMock.expectOne('api/can-codecs/decode');
    expect(decodeRawMode.request.body.kind).toBe('raw');
    decodeRawMode.flush({
      kind: 'raw',
      network: 'J1939_CAN',
      matched: false,
      status: 'unmatched',
      transfer_status: null,
      source_id: null,
      filename: null,
      definition: null,
      payload_length: 2,
      expected_length: null,
      reason: null,
      signals: [],
    });
    await settle();
  });

  it('refreshes density bar /can/buckets on filter and mode changes for <=4000 frame managed runs (F-5)', async () => {
    const ok = { ok: true, reason: null, message: null };
    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.10.0',
      instance: 'inst-f5',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
      session: {
        ...makeSession('run-small-f5', true),
        can: {
          ...makeSession('run-small-f5', true).can,
          state: 'ended',
          total_frames: 9,
          kept_frames: 9,
          ring_log_backed: true,
        },
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await settle();

    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 512,
      chunk_count: 1,
      total_frames: 9,
      retained_frames: 9,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 9,
      oldest_at_ns: 0,
      latest_at_ns: 800_000_000,
      oldest_ms: 0,
      latest_ms: 800,
    };
    const flushBuckets = (req: { flush: (v: Record<string, unknown>) => void }) =>
      req.flush({
        retention,
        from_ns: 0,
        to_ns: 800_000_000,
        from_ms: 0,
        to_ms: 800,
        buckets: [],
        approximate: false,
        complete: true,
        cursor_seq: null,
      });

    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-small-f5/can/'))) {
      if (req.request.url.includes('/summary')) {
        req.flush({
          format: 1,
          retention,
          networks: [
            {
              name: 'J1939_CAN',
              total_frames: 9,
              dropped_frames: 0,
              untimed_dropped: 0,
              dropped_from_ns: null,
              dropped_before_ns: null,
              dropped_from_ms: null,
              dropped_before_ms: null,
            },
          ],
        });
      } else if (req.request.url.includes('/buckets')) {
        flushBuckets(req);
      }
    }
    await settle();

    // Filter Format=STD on <=4,000-frame run (!deep) MUST re-fetch /can/buckets?extended=false
    const fmt = byId('filter-format') as HTMLSelectElement;
    fmt.value = 'std';
    fmt.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    const stdBuckets = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-small-f5/can/buckets') && r.url.includes('extended=false'),
    );
    flushBuckets(stdBuckets);
    await settle();

    // Switch mode raw -> j1939 on <=4,000-frame run MUST re-fetch /can/buckets?extended=true
    byId('mode-j1939')!.click();
    await vi.advanceTimersByTimeAsync(200);
    await settle();

    const j1939Buckets = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-small-f5/can/buckets') && r.url.includes('extended=true'),
    );
    flushBuckets(j1939Buckets);
    for (const jReq of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-small-f5/can/j1939/'),
    )) {
      if (!jReq.cancelled) {
        jReq.flush({
          retention,
          networks: ['J1939_CAN'],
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
  });

  it('shows explicit sidecar warning banner citing totalFrames for local .timeline.json with unread .canlog sidecar (F-6)', async () => {
    const text = (id: string) => byId(id)?.textContent?.trim() ?? '';
    const fileInput = byId('can-file-input') as HTMLInputElement;

    const comp = fixture.componentInstance as unknown as {
      onFileSelected(ev: Event): Promise<void>;
    };
    const loadLocalFile = async (doc: unknown, name: string) => {
      const file = new File([JSON.stringify(doc)], name, { type: 'application/json' });
      Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
      await comp.onFileSelected({ target: fileInput } as unknown as Event);
      await settle();
    };

    // 1. Local .timeline.json with can_log sidecar (total_frames=656, retained_frames=656) and empty inline can_frames: []
    await loadLocalFile(
      {
        vehicle_sil_timeline: 2,
        file: 'simulation.yaml',
        recorded_to_ms: 65_440,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: {
          format: 1,
          max_bytes: 67_108_864,
          total_frames: 656,
          retained_frames: 656,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: 656,
          oldest_ms: 0,
          latest_ms: 65_400,
        },
        can_frames: [],
      },
      'sidecar_only.timeline.json',
    );
    expect(byId('can-banner-local-sidecar')).not.toBeNull();
    expect(text('can-banner-local-sidecar')).toContain('656');
    expect(text('can-banner-local-sidecar')).toContain('.canlog');
    expect(byId('can-banner-empty-recorded')).toBeNull();
    expect(byId('can-banner-not-recorded')).toBeNull();

    // 2. Partial inline preview (1 inline frame < 656 retained) also warns citing both 656 and 1
    await loadLocalFile(
      {
        vehicle_sil_timeline: 2,
        file: 'simulation.yaml',
        recorded_to_ms: 65_440,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: {
          format: 1,
          max_bytes: 67_108_864,
          total_frames: 656,
          retained_frames: 656,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: 656,
          oldest_ms: 0,
          latest_ms: 65_400,
        },
        can_frames: [{ at_ms: 10, network: 'CAN0', id: 0x100, dlc: 1, data: 'AA' }],
      },
      'sidecar_partial.timeline.json',
    );
    expect(byId('can-banner-local-sidecar')).not.toBeNull();
    expect(text('can-banner-local-sidecar')).toContain('656');
    expect(text('can-banner-local-sidecar')).toContain('1');

    // 3. Control: inline timeline with NO can_log and empty can_frames: [] shows can-banner-empty-recorded, NOT sidecar banner
    await loadLocalFile(
      {
        vehicle_sil_timeline: 2,
        file: 'simulation.yaml',
        recorded_to_ms: 100,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_frames: [],
      },
      'empty_inline.timeline.json',
    );
    expect(byId('can-banner-local-sidecar')).toBeNull();
    expect(byId('can-banner-empty-recorded')).not.toBeNull();
  });

  it('does not auto-select an off-window Raw row when focusAtMs is outside the loaded page, and selects the target once its page loads', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 16_384,
      chunk_count: 2,
      total_frames: 4602,
      retained_frames: 4602,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4602,
      oldest_at_ns: 0,
      latest_at_ns: 460_000_000_000,
      oldest_ms: 0,
      latest_ms: 460_000,
    };
    const doc = {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 460_000,
      scenario: null,
      variables: [],
      steps: [],
      series: [],
      limits: { dropped: [] },
      can_log: { format: 1, ...retention },
      can_frames: [],
    };
    const mkRaw = (seq: number, atMs: number) => ({
      seq,
      at_ns: atMs * 1_000_000,
      at_ms: atMs,
      network: 'J1939_CAN',
      id: 0x18ff1000,
      id_hex: '0x18FF1000',
      extended: true,
      dlc: 2,
      data: '2602',
      rtr: false,
      fd: false,
      j1939: null,
    });

    // 1. Focus at=250 while initial loaded page is [410_000..410_200] with hasOlder=true
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-offwin-raw', at: '250' }));
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-offwin-raw').flush(JSON.stringify(doc));
    await settle();
    httpMock.expectOne('api/runs/run-offwin-raw/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'J1939_CAN',
          total_frames: 4602,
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
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-offwin-raw/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush({
          retention,
          from_ns: 0,
          to_ns: 460_000_000_000,
          from_ms: 0,
          to_ms: 460_000,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      } else {
        req.flush({
          retention,
          networks: ['J1939_CAN'],
          items: [mkRaw(4103, 410_100), mkRaw(4104, 410_200)],
          has_more: false,
          scan_limited: false,
          cursor_seq: null,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
        });
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-raw/can/frames'),
    )) {
      req.flush({
        retention,
        networks: ['J1939_CAN'],
        items: [mkRaw(4102, 410_000)],
        has_more: true,
        scan_limited: false,
        cursor_seq: 4102,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
      });
    }
    await settle();

    // Off-window: neither row highlight NOR Inspector auto-selection may fire!
    expect(rows().some((r) => r.getAttribute('data-focus-nearest') === 'true')).toBe(false);
    expect(byId('can-inspector')).toBeNull();

    // Load older page containing target at=250 (seq 4)
    byId('can-load-earlier')!.click();
    await settle();
    const olderReq = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-offwin-raw/can/frames') &&
        r.url.includes('direction=backward'),
    );
    olderReq.flush({
      retention,
      networks: ['J1939_CAN'],
      items: [mkRaw(3, 200), mkRaw(4, 250), mkRaw(5, 300)],
      has_more: true,
      scan_limited: false,
      cursor_seq: 3,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 2,
      requested_evicted: false,
    });
    await settle();

    // Now at=250 is inside the loaded range: seq 4 MUST be both highlighted AND auto-selected!
    const highlighted = rows().filter((r) => r.getAttribute('data-focus-nearest') === 'true');
    expect(highlighted.map((r) => r.getAttribute('data-seq'))).toEqual(['4']);
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('can-inspector')!.textContent).toContain('#4');
    expect(byId('inspector-time')!.textContent?.trim()).toBe('250.000');

    // 2. Symmetric hasNewer=true case: focus at=410_100 while initial page is [100..200] with hasNewer=true
    queryParams$.next(
      convertToParamMap({ timeline: 'api/timeline/run-offwin-raw-newer', at: '410100' }),
    );
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-offwin-raw-newer').flush(JSON.stringify(doc));
    await settle();
    httpMock.expectOne('api/runs/run-offwin-raw-newer/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'J1939_CAN',
          total_frames: 4602,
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
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-raw-newer/can/'),
    )) {
      if (req.request.url.includes('/buckets')) {
        req.flush({
          retention,
          from_ns: 0,
          to_ns: 460_000_000_000,
          from_ms: 0,
          to_ms: 460_000,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      } else {
        req.flush({
          retention,
          networks: ['J1939_CAN'],
          items: [mkRaw(1, 100), mkRaw(2, 200)],
          has_more: true,
          scan_limited: false,
          cursor_seq: 2,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
        });
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-raw-newer/can/frames'),
    )) {
      req.flush({
        retention,
        networks: ['J1939_CAN'],
        items: [],
        has_more: false,
        scan_limited: false,
        cursor_seq: null,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
      });
    }
    await settle();

    expect(rows().some((r) => r.getAttribute('data-focus-nearest') === 'true')).toBe(false);
    expect(byId('can-inspector')).toBeNull();

    byId('can-load-newer')!.click();
    await settle();
    const newerReq = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-offwin-raw-newer/can/frames') &&
        r.url.includes('direction=forward'),
    );
    newerReq.flush({
      retention,
      networks: ['J1939_CAN'],
      items: [mkRaw(4102, 410_000), mkRaw(4103, 410_100), mkRaw(4104, 410_200)],
      has_more: false,
      scan_limited: false,
      cursor_seq: null,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 2,
      requested_evicted: false,
    });
    await settle();

    expect(
      rows()
        .filter((r) => r.getAttribute('data-focus-nearest') === 'true')
        .map((r) => r.getAttribute('data-seq')),
    ).toEqual(['4103']);
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('can-inspector')!.textContent).toContain('#4103');
    expect(byId('inspector-time')!.textContent?.trim()).toBe('410100.000');
  });

  it('does not auto-select an off-window J1939 message when focusAtMs is outside the loaded page, and selects the target once its page loads', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 16_384,
      chunk_count: 2,
      total_frames: 4602,
      retained_frames: 4602,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4602,
      oldest_at_ns: 0,
      latest_at_ns: 460_000_000_000,
      oldest_ms: 0,
      latest_ms: 460_000,
    };
    const doc = {
      vehicle_sil_timeline: 2,
      file: 'simulation.yaml',
      recorded_to_ms: 460_000,
      scenario: null,
      variables: [],
      steps: [],
      series: [],
      limits: { dropped: [] },
      can_log: { format: 1, ...retention },
      can_frames: [],
    };
    const mkJ1939 = (seq: number, atMs: number) => ({
      seq,
      first_seq: seq,
      last_seq: seq,
      at_ns: atMs * 1_000_000,
      at_ms: atMs,
      started_at_ns: atMs * 1_000_000,
      started_at_ms: atMs,
      ack_at_ns: null,
      ack_at_ms: null,
      network: 'J1939_CAN',
      transport: 'single' as const,
      status: 'complete' as const,
      abort_reason: 0,
      priority: 6,
      pgn: 0xff10,
      pgn_hex: '0xFF10',
      pdu1: false,
      sa: 0,
      sa_hex: '0x00',
      da: null,
      da_hex: null,
      da_kind: 'none' as const,
      length: 2,
      expected_length: 2,
      data: '2602',
      frame_count: 1,
      packets_expected: 1,
      packets_received: 1,
      retransmit_count: 0,
      conflicting_packets: 0,
    });

    // 1. Focus at=250 in J1939 mode while initial loaded page is [410_000..410_200] with hasOlder=true
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-offwin-j1939',
        at: '250',
        mode: 'j1939',
      }),
    );
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-offwin-j1939').flush(JSON.stringify(doc));
    await settle();
    httpMock.expectOne('api/runs/run-offwin-j1939/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'J1939_CAN',
          total_frames: 4602,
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
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-offwin-j1939/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush({
          retention,
          from_ns: 0,
          to_ns: 460_000_000_000,
          from_ms: 0,
          to_ms: 460_000,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      } else {
        req.flush({
          retention,
          networks: ['J1939_CAN'],
          items: [mkJ1939(4103, 410_100), mkJ1939(4104, 410_200)],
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
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-j1939/can/j1939/messages'),
    )) {
      req.flush({
        retention,
        networks: ['J1939_CAN'],
        items: [mkJ1939(4102, 410_000)],
        has_more: true,
        scan_limited: false,
        cursor_at_ns: 410_000_000_000,
        cursor_seq: 4102,
        scanned_chunks: 1,
        skipped_chunks: 0,
        total_chunks_in_range: 2,
        requested_evicted: false,
        skipped_non_j1939_frames: 0,
      });
    }
    await settle();

    // Off-window: NO highlight, NO Inspector auto-selection, and NO detail fetch for off-window row #4102!
    expect(rows().some((r) => r.getAttribute('data-focus-nearest') === 'true')).toBe(false);
    expect(byId('can-inspector')).toBeNull();
    httpMock.expectNone('api/runs/run-offwin-j1939/can/j1939/messages/4102');

    // Load older page containing target at=250 (seq 4)
    byId('can-load-earlier')!.click();
    await settle();
    const olderReq = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-offwin-j1939/can/j1939/messages') &&
        r.url.includes('direction=backward'),
    );
    olderReq.flush({
      retention,
      networks: ['J1939_CAN'],
      items: [mkJ1939(3, 200), mkJ1939(4, 250), mkJ1939(5, 300)],
      has_more: true,
      scan_limited: false,
      cursor_at_ns: 200_000_000,
      cursor_seq: 3,
      scanned_chunks: 1,
      skipped_chunks: 0,
      total_chunks_in_range: 2,
      requested_evicted: false,
      skipped_non_j1939_frames: 0,
    });
    await settle();
    const detailReq = httpMock.expectOne('api/runs/run-offwin-j1939/can/j1939/messages/4');
    detailReq.flush({
      retention,
      message: mkJ1939(4, 250),
      frames: [],
      evicted: false,
      partial_frames_evicted: false,
    });
    await settle();

    // Target J1939 message seq 4 MUST be both highlighted AND auto-selected!
    const highlighted = rows().filter((r) => r.getAttribute('data-focus-nearest') === 'true');
    expect(highlighted.map((r) => r.getAttribute('data-seq'))).toEqual(['4']);
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('can-inspector')!.getAttribute('data-inspector-kind')).toBe('j1939-message');
    expect(byId('can-inspector')!.textContent).toContain('#4');
    expect(byId('inspector-j1939-time')!.textContent?.trim()).toBe('250.000');

    // 2. Symmetric hasNewer=true case: focus at=410_100 while initial page is [100..200] with hasNewer=true
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-offwin-j1939-newer',
        at: '410100',
        mode: 'j1939',
      }),
    );
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-offwin-j1939-newer').flush(JSON.stringify(doc));
    await settle();
    httpMock.expectOne('api/runs/run-offwin-j1939-newer/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'J1939_CAN',
          total_frames: 4602,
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
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-j1939-newer/can/'),
    )) {
      if (req.request.url.includes('/buckets')) {
        req.flush({
          retention,
          from_ns: 0,
          to_ns: 460_000_000_000,
          from_ms: 0,
          to_ms: 460_000,
          buckets: [],
          approximate: false,
          complete: true,
          cursor_seq: null,
        });
      } else {
        req.flush({
          retention,
          networks: ['J1939_CAN'],
          items: [mkJ1939(1, 100), mkJ1939(2, 200)],
          has_more: true,
          scan_limited: false,
          cursor_at_ns: 200_000_000,
          cursor_seq: 2,
          scanned_chunks: 1,
          skipped_chunks: 0,
          total_chunks_in_range: 2,
          requested_evicted: false,
          skipped_non_j1939_frames: 0,
        });
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-j1939-newer/can/j1939/messages'),
    )) {
      req.flush({
        retention,
        networks: ['J1939_CAN'],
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
    }
    await settle();

    expect(rows().some((r) => r.getAttribute('data-focus-nearest') === 'true')).toBe(false);
    expect(byId('can-inspector')).toBeNull();
    httpMock.expectNone('api/runs/run-offwin-j1939-newer/can/j1939/messages/2');

    byId('can-load-newer')!.click();
    await settle();
    const newerReq = httpMock.expectOne(
      (r) =>
        r.url.startsWith('api/runs/run-offwin-j1939-newer/can/j1939/messages') &&
        r.url.includes('direction=forward'),
    );
    newerReq.flush({
      retention,
      networks: ['J1939_CAN'],
      items: [mkJ1939(4102, 410_000), mkJ1939(4103, 410_100), mkJ1939(4104, 410_200)],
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
    const detailNewerReq = httpMock.expectOne(
      'api/runs/run-offwin-j1939-newer/can/j1939/messages/4103',
    );
    detailNewerReq.flush({
      retention,
      message: mkJ1939(4103, 410_100),
      frames: [],
      evicted: false,
      partial_frames_evicted: false,
    });
    await settle();

    expect(
      rows()
        .filter((r) => r.getAttribute('data-focus-nearest') === 'true')
        .map((r) => r.getAttribute('data-seq')),
    ).toEqual(['4103']);
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('can-inspector')!.textContent).toContain('#4103');
    expect(byId('inspector-j1939-time')!.textContent?.trim()).toBe('410100.000');
  });

  it('preserves replayCursorAtMs on closeInspector and updates it on jumpToBucketMs without selecting a row', async () => {
    const retention = {
      available: true,
      recording: false,
      closed: true,
      clean_close: true,
      max_bytes: 1_048_576,
      retained_bytes: 256,
      chunk_count: 1,
      total_frames: 4,
      retained_frames: 4,
      dropped_frames: 0,
      untimed_dropped: 0,
      oldest_seq: 1,
      latest_seq: 4,
      oldest_at_ns: 50_000_000,
      latest_at_ns: 250_000_000,
      oldest_ms: 50,
      latest_ms: 250,
    };
    const mkFrameItem = (seq: number, atMs: number) => ({
      seq,
      at_ns: atMs * 1_000_000,
      at_ms: atMs,
      network: 'CAN1',
      id: 0x100,
      id_hex: '0x100',
      extended: false,
      rtr: false,
      fd: false,
      dlc: 2,
      data: '1122',
      j1939: null,
    });

    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/run-cursor', at: '120' }));
    await settle();
    httpMock.expectOne('api/timeline/run-cursor').flush(
      JSON.stringify({
        vehicle_sil_timeline: 2,
        file: 'cursor-replay.yaml',
        recorded_to_ms: 400,
        scenario: null,
        variables: [],
        steps: [],
        series: [],
        limits: { dropped: [] },
        can_log: { format: 1, ...retention },
        can_frames: [],
        faults: [
          {
            index: 0,
            placement: 'can_bus_simulator',
            network: 'CAN1',
            participant: 'Brake',
            controller: 'CanCtrl0',
            direction: 'rx',
            requested_start_ms: 100,
            requested_end_ms: 200,
            effective_start_ms: 100,
            effective_end_ms: 200,
            end_reason: 'requested_end',
            drop_counts: { tx_canceled: 0, rx_suppressed: 4 },
            matched_controllers: 1,
          },
          {
            index: 1,
            placement: 'can_bus_simulator',
            network: 'CAN1',
            participant: 'Engine',
            controller: null,
            direction: 'tx',
            requested_start_ms: 220,
            requested_end_ms: 280,
            effective_start_ms: 220,
            effective_end_ms: 280,
            end_reason: 'requested_end',
            drop_counts: { tx_canceled: 2, rx_suppressed: 0 },
            matched_controllers: 1,
          },
        ],
      }),
    );
    await settle();

    httpMock.expectOne('api/runs/run-cursor/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'CAN1',
          total_frames: 4,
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

    const bucketsResp = {
      retention,
      from_ns: 0,
      to_ns: 300_000_000,
      from_ms: 0,
      to_ms: 300,
      buckets: [
        {
          from_ns: 0,
          to_ns: 100_000_000,
          from_ms: 0,
          to_ms: 100,
          count: 1,
          first_seq: 1,
          last_seq: 1,
        },
        {
          from_ns: 100_000_000,
          to_ns: 200_000_000,
          from_ms: 100,
          to_ms: 200,
          count: 2,
          first_seq: 2,
          last_seq: 3,
        },
        {
          from_ns: 200_000_000,
          to_ns: 300_000_000,
          from_ms: 200,
          to_ms: 300,
          count: 1,
          first_seq: 4,
          last_seq: 4,
        },
      ],
      approximate: false,
      complete: true,
      cursor_seq: null,
    };
    const items = [
      mkFrameItem(1, 50),
      mkFrameItem(2, 120),
      mkFrameItem(3, 200),
      mkFrameItem(4, 250),
    ];
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-cursor/can/'))) {
      if (req.request.url.includes('/can/buckets')) {
        req.flush(bucketsResp);
      } else if (req.request.url.includes('/can/frames')) {
        req.flush({
          retention,
          networks: ['CAN1'],
          items: req.request.url.includes('direction=backward')
            ? items.slice(0, 2)
            : items.slice(2),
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
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-cursor/can/frames'))) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items: req.request.url.includes('direction=backward') ? items.slice(0, 2) : items.slice(2),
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

    // Initially at ?at=120 -> [100, 200) rx fault is active and row #2 is auto-selected
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('can-fault-banner')?.getAttribute('data-tap-asymmetry')).toBe('true');

    // Select row at 250 ms -> [220, 280) tx fault becomes active
    rows()[3].click();
    await settle();
    expect(byId('can-fault-banner')?.getAttribute('data-tap-asymmetry')).toBe('false');

    // Close inspector -> selection clears, but replayCursorAtMs MUST stay at 250 ms (not snap back to ?at=120)
    byId('inspector-close')!.click();
    await settle();
    expect(byId('can-inspector')).toBeNull();
    expect(byId('can-fault-banner')?.getAttribute('data-tap-asymmetry')).toBe('false');

    // jumpToBucketMs(50) via density bar -> moves replayCursorAtMs outside both faults without selecting a row
    const bars = [
      ...el().querySelectorAll<HTMLButtonElement>('[data-testid="can-density-bar"] button'),
    ];
    expect(bars.length).toBeGreaterThanOrEqual(2);
    bars[0].click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-cursor/can/frames'))) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items,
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
    expect(byId('can-inspector')).toBeNull();
    expect(byId('can-fault-banner')).toBeNull();

    // jumpToBucketMs(150) -> moves replayCursorAtMs into [100, 200) rx fault without selecting a row
    bars[1].click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-cursor/can/frames'))) {
      req.flush({
        retention,
        networks: ['CAN1'],
        items,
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
    expect(byId('can-inspector')).toBeNull();
    expect(byId('can-fault-banner')?.getAttribute('data-tap-asymmetry')).toBe('true');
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

  it('renders inline Decode column for live WS rows via decode-batch, REST scrollback/latest via ?decode=summary, and surfaces codec sync_warnings & origin', async () => {
    const codec1 = {
      id: 'codec-1',
      network: 'CAN1',
      filename: 'codecs/engine.yaml',
      format: 'yaml' as const,
      source_kind: 'file' as const,
      origin: 'config' as const,
      file: 'codecs/engine.yaml',
      message_count: 1,
      raw_count: 1,
      j1939_count: 0,
    };
    httpMock.expectOne('api/can-codecs').flush(
      codecListPayload([codec1], true, null, [
        {
          network: 'CAN2',
          file: 'codecs/broken.yaml',
          code: 'invalid-codec',
          message: 'syntax error on line 3',
        },
      ]),
    );
    fake.last().open();
    sendHello('run-inline');
    sendFrames(
      [
        [1, 10, 0, 0x123, 0, 8, '4006000000000000'],
        [2, 20, 1, 0x456, 0, 4, '01020304'], // CAN2 has no registered codec -> skipped!
      ],
      'run-inline',
    );
    await vi.advanceTimersByTimeAsync(LIVE_UPDATE_THROTTLE_MS + BATCH_MS);
    await settle();

    // Toggle badge reflects sync_warnings count; opening codec panel shows banner & origin
    expect(byId('can-codec-sync-warning-badge')?.textContent?.trim()).toBe('!1');
    byId('can-codec-toggle')!.click();
    await settle();
    expect(byId('can-codec-sync-warnings')?.textContent).toContain('codecs/broken.yaml');
    expect(byId('can-codec-sync-warnings')?.textContent).toContain('simulation.yaml');
    expect(byId('can-codec-origin')?.getAttribute('data-origin')).toBe('config');
    expect(byId('can-codec-origin')?.getAttribute('title')).toContain('simulation.yaml');

    // Only CAN1 row is batched via POST api/can-codecs/decode-batch (CAN2 has 0 codecs)
    const batchReq = httpMock.expectOne('api/can-codecs/decode-batch');
    expect(batchReq.request.body.items).toEqual([
      {
        kind: 'raw',
        network: 'CAN1',
        can_id: 0x123,
        extended: false,
        rtr: false,
        data: '4006000000000000',
      },
    ]);
    batchReq.flush({
      codec_revision: 1,
      items: [
        {
          status: 'decoded',
          transfer_status: null,
          source_id: 'codec-1',
          message_name: 'Eng',
          total_signals: 8,
          error_count: 1,
          signals: [
            { name: 'Speed', state: 'valid', physical: 200, unit: 'rpm', label: null },
            { name: 'Fault', state: 'error', physical: null, unit: '', label: null },
          ],
        },
      ],
    });
    await settle();

    const traceDecodes = [...el().querySelectorAll('[data-testid="trace-decode"]')];
    expect(traceDecodes.length).toBe(2);
    expect(traceDecodes[0].textContent).toContain('Eng');
    expect(traceDecodes[0].textContent).toContain('200 rpm');
    expect(traceDecodes[0].textContent).toContain('!1');
    expect(traceDecodes[0].textContent).toContain('+6');
    expect(traceDecodes[1].textContent?.trim()).toBe('—');

    // Server replay Trace -> requests ?decode=summary and populates cache without extra decode-batch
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
    queryParams$.next(convertToParamMap({ timeline: '/api/timeline/rep-inline' }));
    await settle();
    httpMock.expectOne('api/timeline/rep-inline').flush(
      JSON.stringify({
        vehicle_sil_timeline: 3,
        file: 'rep-inline.yaml',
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
    httpMock.expectOne('api/runs/rep-inline/can/summary').flush({
      format: 1,
      retention,
      networks: [
        {
          name: 'CAN1',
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
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/rep-inline/can/buckets'))
      .flush({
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
    const framesReq = httpMock.expectOne((r) => r.url.startsWith('api/runs/rep-inline/can/frames'));
    expect(framesReq.request.urlWithParams).toContain('decode=summary');
    framesReq.flush({
      codec_revision: 1,
      retention,
      networks: ['CAN1'],
      items: [
        {
          seq: 9,
          at_ns: 90_000_000,
          at_ms: 90,
          network: 'CAN1',
          id: 0x123,
          id_hex: '0x123',
          extended: false,
          dlc: 8,
          data: '4006000000000000',
          rtr: false,
          fd: false,
          j1939: null,
          decode: {
            status: 'decoded',
            transfer_status: null,
            source_id: 'codec-1',
            message_name: 'Eng',
            total_signals: 2,
            error_count: 0,
            signals: [{ name: 'Speed', state: 'valid', physical: 205, unit: 'rpm', label: null }],
          },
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
    const restTraceDecodes = [...el().querySelectorAll('[data-testid="trace-decode"]')];
    expect(restTraceDecodes.length).toBe(1);
    expect(restTraceDecodes[0].textContent).toContain('205 rpm');
    httpMock.expectNone('api/can-codecs/decode-batch');

    // Switch to Latest view -> loads GET api/runs/rep-inline/can/latest?decode=summary
    byId('view-latest')!.click();
    await settle();
    const latestReq = httpMock.expectOne(
      (r) => r.urlWithParams === 'api/runs/rep-inline/can/latest?decode=summary',
    );
    latestReq.flush({
      codec_revision: 1,
      retention,
      overflow: 0,
      entries: [
        {
          latest: {
            seq: 1,
            at_ns: 10_000_000,
            at_ms: 10,
            network: 'CAN1',
            id: 0x123,
            id_hex: '0x123',
            extended: false,
            dlc: 8,
            data: '4006000000000000',
            rtr: false,
            fd: false,
            j1939: null,
            decode: {
              status: 'decoded',
              transfer_status: null,
              source_id: 'codec-1',
              message_name: 'Eng',
              total_signals: 8,
              error_count: 1,
              signals: [{ name: 'Speed', state: 'valid', physical: 200, unit: 'rpm', label: null }],
            },
          },
          prev_data: null,
          prev_dlc: null,
          count: 1,
          last_interval_ms: null,
          last_at_ms: 10,
        },
      ],
    });
    await settle();
    const latestDecode = el().querySelector('[data-testid="latest-decode"]');
    expect(latestDecode?.textContent).toContain('Eng');
    expect(latestDecode?.textContent).toContain('200 rpm');
    httpMock.expectNone('api/can-codecs/decode-batch');
  });
});
