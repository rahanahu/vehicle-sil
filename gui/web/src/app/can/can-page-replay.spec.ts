import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { TimelineCompareStore } from '../core/timeline-compare-store';
import { CanPage, DEFAULT_RENDER_WINDOW } from './can-page';
import {
  canBucketsPage,
  canFramesPage,
  canJ1939Message,
  canNetSummary,
  canRetention,
  canSummaryResponse,
  canTimelineDoc,
  createCanPageHarness,
} from './can-page-test-harness';

describe('CanPage replay & cross-navigation', () => {
  const harness = createCanPageHarness();
  const { el, byId, text, rows, settle } = harness;
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let router: Router;
  let queryParams$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let fixture: ComponentFixture<CanPage>;

  beforeEach(async () => {
    await harness.setup();
    ({ fake, httpMock, fixture, queryParams$ } = harness);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    harness.teardown('full');
  });

  function timelineDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return canTimelineDoc({
      scenario: {
        file: 'scenarios/fails.yaml',
        name: 'speed too high',
        status: 'failed',
        over_at_ms: 50,
      },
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
      limits: { dropped: [], can_dropped: [] },
      ...extra,
    });
  }

  function sendEndedSession(timelineUrl: string | null) {
    fake.last().open();
    const base = harness.makeCanSession('run-1');
    harness.sendHelloSession(
      {
        ...base,
        state: 'ended',
        phase: 'ended',
        last_t_ms: 100,
        timeline_url: timelineUrl,
        launcher: { ...base.launcher, running: false, process_alive: false, exit_code: 0 },
        can: {
          ...base.can,
          state: 'ended',
          networks: ['J1939_CAN'],
          total_frames: 1,
          kept_frames: 1,
          latest_seq: 1,
        },
      },
      'run-1',
    );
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

    // Clicking "ライブへ戻る" exits replay cleanly and clears compare/mode/view params as well
    byId('can-back-live')?.click();
    TestBed.tick();
    expect(byId('can-replay-banner')).toBeNull();
    expect(navSpy).toHaveBeenCalledWith(['/can'], {
      queryParams: {
        timeline: null,
        compare: null,
        compareRole: null,
        at: null,
        mode: null,
        view: null,
      },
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

    // 3. non-active run with frames shows BOTH SPA Run-timeline jump button (pinned) and standalone timeline link
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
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
    expect(byId('can-open-timeline-at')).not.toBeNull();
    byId('can-open-timeline-at')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/'], {
      queryParams: { timeline: 'api/timeline/older-run', at: 20 },
    });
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
      queryParams: {
        timeline: null,
        compare: null,
        compareRole: null,
        at: null,
        mode: null,
        view: null,
      },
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

  it('renders unmeasured drop counts as 未計測 for ecu_gate while keeping measured 0 for can_bus_simulator', async () => {
    queryParams$.next(
      convertToParamMap({ timeline: '/api/timeline/run-gate-unmeasured', at: '150' }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-gate-unmeasured').flush(
      JSON.stringify(
        timelineDoc({
          recorded_to_ms: 300,
          can_frames: [
            { at_ms: 150, network: 'CAN0', id: 0x100, extended: false, dlc: 1, data: 'AA' },
          ],
          faults: [
            {
              index: 0,
              placement: 'ecu_gate',
              network: 'CAN0',
              network_kind: 'can',
              participant: 'Pump',
              direction: 'rx',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'cleared',
              drop_counts: { tx_canceled: 0, rx_suppressed: 0, measured: false },
              matched_controllers: 1,
            },
            {
              index: 1,
              placement: 'can_bus_simulator',
              network: 'CAN0',
              network_kind: 'can',
              participant: 'Engine',
              direction: 'tx',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'scheduled_end',
              drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
              matched_controllers: 1,
            },
            {
              index: 2,
              placement: 'ecu_gate',
              network: 'CAN0',
              network_kind: 'can',
              participant: 'Brake',
              direction: 'rx',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'cleared',
              drop_counts: { tx_canceled: 0, rx_suppressed: 0, measured: true },
              matched_controllers: 1,
            },
            {
              index: 3,
              placement: 'ecu_gate',
              network: 'CAN0',
              network_kind: 'can',
              participant: 'Legacy',
              direction: 'rx',
              requested_start_ms: 100,
              requested_end_ms: 200,
              effective_start_ms: 100,
              effective_end_ms: 200,
              end_reason: 'cleared',
              drop_counts: { tx_canceled: 0, rx_suppressed: 0 },
              matched_controllers: 1,
            },
          ],
        }),
      ),
    );
    await settle();

    const dropCells = [
      ...el().querySelectorAll<HTMLElement>('[data-testid="can-fault-drops"]'),
    ].map((node) => node.textContent?.trim() ?? '');
    expect(dropCells).toHaveLength(4);
    expect(dropCells[0]).toContain('TX キャンセル: 未計測');
    expect(dropCells[0]).toContain('RX 抑止: 未計測');
    expect(dropCells[0]).not.toContain(': 0');
    expect(dropCells[1]).toContain('TX キャンセル: 0');
    expect(dropCells[1]).toContain('RX 抑止: 0');
    expect(dropCells[2]).toContain('TX キャンセル: 0');
    expect(dropCells[2]).toContain('RX 抑止: 0');
    expect(dropCells[3]).toContain('TX キャンセル: 未計測');
    expect(dropCells[3]).toContain('RX 抑止: 未計測');
  });

  it('hides CanFaultBanner in live external monitor mode and preserves it in Replay after monitor ends', async () => {
    // 1. Live external monitor mode renders no CanFaultBanner and issues no /api/runs/* queries
    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 7,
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
      vehicle_sil_gui: 7,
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
          : canBucketsPage(
              {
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
              0,
              0,
            ),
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
          : canBucketsPage(
              {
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
              0,
              0,
            ),
      );
    }
    await settle();
    expect(byId('can-external-error')).toBeNull();
  });

  it('toggles Before ⇄ After while preserving mode, view, filters, decode cache, and non-inverted / return (including atMs === null)', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const afterDoc = timelineDoc({
      scenario: { file: 'scenarios/fails.yaml', name: 'after-run', status: 'failed' },
      recorded_to_ms: 900,
      can_frames: [
        {
          at_ms: 100,
          network: 'J1939_CAN',
          id: 0x0cf00400,
          extended: true,
          dlc: 8,
          data: '000000581B000000',
        },
        {
          at_ms: 900,
          network: 'J1939_CAN',
          id: 0x0cf00400,
          extended: true,
          dlc: 8,
          data: '0000006009000000',
        },
      ],
    });
    const beforeDoc = timelineDoc({
      scenario: { file: 'scenarios/throttle.yaml', name: 'before-run', status: 'passed' },
      recorded_to_ms: 900,
      can_frames: [
        {
          at_ms: 100,
          network: 'J1939_CAN',
          id: 0x0cf00400,
          extended: true,
          dlc: 8,
          data: '000000581B000000',
        },
      ],
    });

    // Open in compare mode (After active, initial URL mode=raw&view=trace)
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-after',
        compare: 'api/timeline/run-before',
        compareRole: 'after',
        at: '100',
        mode: 'raw',
        view: 'trace',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-after').flush(JSON.stringify(afterDoc));
    await settle();

    expect(byId('can-compare-bar')).not.toBeNull();
    expect(byId('can-compare-after')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('can-compare-before')?.getAttribute('aria-pressed')).toBe('false');
    // Standalone tab link appends &compare=/api/timeline/run-before
    expect(byId('can-open-timeline-tab')?.getAttribute('href')).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2Frun-after&compare=%2Fapi%2Ftimeline%2Frun-before&at=100&lang=ja',
    );

    // Seed inline decode cache via observeRevision + ingestFramesResponse to confirm it stays warm across Before ⇄ After toggle
    const pageInternals = fixture.componentInstance as unknown as {
      rowDecode: {
        cache: {
          observeRevision: (rev: number) => boolean;
          ingestFramesResponse: (resp: unknown) => void;
          getFrame: (frame: {
            network: string;
            id: number;
            extended: boolean;
            rtr: boolean;
            dataHex: string;
          }) => unknown;
          state: () => { revision: number; size: number };
        };
      };
    };
    pageInternals.rowDecode.cache.observeRevision(7);
    pageInternals.rowDecode.cache.ingestFramesResponse({
      codec_revision: 7,
      networks: ['J1939_CAN'],
      items: [
        {
          seq: 1,
          at_ns: 100_000_000,
          at_ms: 100,
          network: 'J1939_CAN',
          id: 0x0cf00400,
          id_hex: '0x0CF00400',
          extended: true,
          rtr: false,
          fd: false,
          dlc: 8,
          data: '000000581B000000',
          decode: {
            status: 'decoded',
            definition_name: 'EEC1',
            signals: [{ name: 'EngineSpeed', physical: 875, unit: 'rpm', state: 'valid' }],
            hidden_error_count: 0,
            total_signals: 1,
          },
        },
      ],
    });
    const probeFrame = {
      network: 'J1939_CAN',
      id: 0x0cf00400,
      extended: true,
      rtr: false,
      dataHex: '000000581B000000',
    };
    expect(pageInternals.rowDecode.cache.getFrame(probeFrame)).toBeTruthy();

    // User switches to J1939 mode and sets bus + PGN filters (without touching URL)
    byId('mode-j1939')?.click();
    await settle();
    const busSelect = byId<HTMLSelectElement>('filter-bus');
    if (busSelect) {
      busSelect.value = 'J1939_CAN';
      busSelect.dispatchEvent(new Event('change'));
    }
    const pgnInput = byId<HTMLInputElement>('filter-j1939-pgn');
    if (pgnInput) {
      pgnInput.value = '0xF004';
      pgnInput.dispatchEvent(new Event('input'));
    }
    await settle();

    // Clicking Before carries explicit mode='j1939' & view='trace' and at=100
    byId('can-compare-before')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/run-before',
        compare: 'api/timeline/run-after',
        compareRole: 'before',
        at: 100,
        mode: 'j1939',
        view: 'trace',
      },
    });

    // Simulate Router applying the flipped params
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-before',
        compare: 'api/timeline/run-after',
        compareRole: 'before',
        at: '100',
        mode: 'j1939',
        view: 'trace',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-before').flush(JSON.stringify(beforeDoc));
    await settle();

    // Mode, filters, and inline decode cache stay preserved on Before side
    expect(byId('mode-j1939')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId<HTMLSelectElement>('filter-bus')?.value).toBe('J1939_CAN');
    expect(byId<HTMLInputElement>('filter-j1939-pgn')?.value).toBe('0xF004');
    expect(byId('can-compare-before')?.getAttribute('aria-pressed')).toBe('true');
    expect(pageInternals.rowDecode.cache.state().revision).toBe(7);
    expect(pageInternals.rowDecode.cache.getFrame(probeFrame)).toBeTruthy();

    // Returning to / while viewing compareRole=before MUST NOT invert After and Before
    byId('can-return-timeline')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/'], {
      queryParams: {
        timeline: 'api/timeline/run-after',
        compare: 'api/timeline/run-before',
        at: 100,
      },
    });

    // Return to / works even when atMs === null (omits ?at= while preserving timeline & compare)
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-before',
        compare: 'api/timeline/run-after',
        compareRole: 'before',
      }),
    );
    await settle();
    byId('inspector-close')?.click();
    await settle();
    byId('can-return-timeline')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/'], {
      queryParams: {
        timeline: 'api/timeline/run-after',
        compare: 'api/timeline/run-before',
      },
    });
  });

  it('preserves divergence focusAtMs instead of end-of-run Latest timestamp when toggling Before ⇄ After in Latest view', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const doc = timelineDoc({
      recorded_to_ms: 950,
      can_frames: [
        { at_ms: 100, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: '0001' },
        { at_ms: 950, network: 'CAN1', id: 0x100, extended: false, dlc: 2, data: '0002' },
      ],
    });

    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-after',
        compare: 'api/timeline/run-before',
        compareRole: 'after',
        at: '100',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-after').flush(JSON.stringify(doc));
    await settle();

    // Switch to Latest view and click the row whose latest frame is at 950 ms (end of run)
    byId('view-latest')?.click();
    await settle();
    const latestRow = el().querySelector<HTMLTableRowElement>('[data-testid="can-latest-row"]');
    expect(latestRow).not.toBeNull();
    latestRow!.click();
    await settle();
    expect(text('inspector-time')).toBe('950.000');

    // Toggling Before ⇄ After must carry focusAtMs (100), NOT 950, and carry view='latest'
    byId('can-compare-swap')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/run-before',
        compare: 'api/timeline/run-after',
        compareRole: 'before',
        at: 100,
        mode: 'raw',
        view: 'latest',
      },
    });
  });

  it('resolves local:after / local:before from TimelineCompareStore with zero HTTP fetch, hides standalone link, and clears compare params on standalone file picker', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const store = TestBed.inject(TimelineCompareStore);

    const afterRes = store.setLocalText(
      'local:after',
      timelineDoc({
        scenario: { file: 'scenarios/after.yaml', name: 'local-after', status: 'failed' },
        can_frames: [
          { at_ms: 50, network: 'CAN1', id: 0x201, extended: false, dlc: 2, data: 'AA55' },
        ],
      }),
      'after.timeline.json',
    );
    const beforeRes = store.setLocalText(
      'local:before',
      timelineDoc({
        scenario: { file: 'scenarios/before.yaml', name: 'local-before', status: 'passed' },
        can_frames: [
          { at_ms: 50, network: 'CAN1', id: 0x201, extended: false, dlc: 2, data: '1122' },
        ],
      }),
      'before.timeline.json',
    );
    expect(afterRes.ok).toBe(true);
    expect(beforeRes.ok).toBe(true);

    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
        at: '50',
      }),
    );
    await settle();

    // Zero HTTP requests for local:* slots
    expect(httpMock.match((r) => r.url.includes('local'))).toHaveLength(0);
    expect(byId('can-replay-banner')).not.toBeNull();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('AA 55');
    // Inspector allows SPA / return, but hides standalone tab link for local:*
    expect(byId('can-open-timeline-at')).not.toBeNull();
    expect(byId('can-open-timeline-tab')).toBeNull();

    // Flip to local:before
    byId('can-compare-before')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'local:before',
        compare: 'local:after',
        compareRole: 'before',
        at: 50,
        mode: 'raw',
        view: 'trace',
      },
    });
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:before',
        compare: 'local:after',
        compareRole: 'before',
        at: '50',
      }),
    );
    await settle();
    expect(httpMock.match((r) => r.url.includes('local'))).toHaveLength(0);
    expect(rows()[0].textContent).toContain('11 22');

    // Return to / from local:before preserves local:after as timeline and local:before as compare
    byId('can-open-timeline-at')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/'], {
      queryParams: {
        timeline: 'local:after',
        compare: 'local:before',
        at: 50,
      },
    });

    // Standalone file picker clears timeline, compare, compareRole, at, mode, and view
    const fileInput = byId<HTMLInputElement>('can-file-input')!;
    const picked = new File(
      [
        JSON.stringify(
          timelineDoc({
            can_frames: [
              { at_ms: 10, network: 'CAN1', id: 0x300, extended: false, dlc: 1, data: 'FF' },
            ],
          }),
        ),
      ],
      'picked.timeline.json',
      { type: 'application/json' },
    );
    Object.defineProperty(fileInput, 'files', { value: [picked], configurable: true });
    fileInput.dispatchEvent(new Event('change'));
    await settle();
    expect(navSpy).toHaveBeenCalledWith(['/can'], {
      queryParams: {
        timeline: null,
        compare: null,
        compareRole: null,
        at: null,
        mode: null,
        view: null,
      },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  it('does not auto-open trace-frame inspector or drift divergence at=50 across repeated Latest-view Before ⇄ After toggles and / return', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const store = TestBed.inject(TimelineCompareStore);

    expect(
      store.setLocalText(
        'local:after',
        timelineDoc({
          recorded_to_ms: 240,
          can_frames: [
            { at_ms: 100, network: 'CAN1', id: 0x201, extended: false, dlc: 2, data: 'AA01' },
            { at_ms: 240, network: 'CAN1', id: 0x201, extended: false, dlc: 2, data: 'AA02' },
          ],
        }),
        'after.timeline.json',
      ).ok,
    ).toBe(true);
    expect(
      store.setLocalText(
        'local:before',
        timelineDoc({
          recorded_to_ms: 240,
          can_frames: [
            { at_ms: 90, network: 'CAN1', id: 0x201, extended: false, dlc: 2, data: 'BB01' },
            { at_ms: 240, network: 'CAN1', id: 0x201, extended: false, dlc: 2, data: 'BB02' },
          ],
        }),
        'before.timeline.json',
      ).ok,
    ).toBe(true);

    // 1. Open /can at divergence time at=50, switch to Latest view, and select row at 240 ms
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
        at: '50',
      }),
    );
    await settle();

    byId('view-latest')?.click();
    await settle();
    const afterLatestRow = el().querySelector<HTMLTableRowElement>(
      '[data-testid="can-latest-row"]',
    );
    expect(afterLatestRow).not.toBeNull();
    afterLatestRow!.click();
    await settle();
    expect(text('inspector-time')).toBe('240.000');

    // 2. Toggle to Before (nearest frame 90 ms) -> carries at=50 and view='latest'
    byId('can-compare-before')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'local:before',
        compare: 'local:after',
        compareRole: 'before',
        at: 50,
        mode: 'raw',
        view: 'latest',
      },
    });
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:before',
        compare: 'local:after',
        compareRole: 'before',
        at: '50',
        mode: 'raw',
        view: 'latest',
      }),
    );
    await settle();

    // Latest view MUST NOT auto-open trace-frame inspector for nearest frame 90 ms
    expect(byId('view-latest')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('can-inspector')).toBeNull();

    // 3. Toggle back to After while still in Latest (unselected) -> preserves at=50 (no drift to 90)
    byId('can-compare-after')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
        at: 50,
        mode: 'raw',
        view: 'latest',
      },
    });
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
        at: '50',
        mode: 'raw',
        view: 'latest',
      }),
    );
    await settle();
    expect(byId('can-inspector')).toBeNull();

    // 4. Returning to / from Latest view (unselected OR after selecting & closing 240 ms row) keeps at=50
    byId('can-return-timeline')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/'], {
      queryParams: {
        timeline: 'local:after',
        compare: 'local:before',
        at: 50,
      },
    });

    el().querySelector<HTMLTableRowElement>('[data-testid="can-latest-row"]')?.click();
    await settle();
    expect(text('inspector-time')).toBe('240.000');
    byId('inspector-close')?.click();
    await settle();
    expect(byId('can-inspector')).toBeNull();

    byId('can-return-timeline')?.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/'], {
      queryParams: {
        timeline: 'local:after',
        compare: 'local:before',
        at: 50,
      },
    });
  });

  it('clears stale mode/view query params in returnToLive() and onFileSelected() so toolbar changes are not rolled back', async () => {
    const mergeNavigate = vi
      .spyOn(router, 'navigate')
      .mockImplementation(async (_commands, extras) => {
        if (extras?.queryParams) {
          const next: Record<string, string> = {};
          if (extras.queryParamsHandling === 'merge') {
            for (const key of queryParams$.value.keys) {
              const val = queryParams$.value.get(key);
              if (val !== null) next[key] = val;
            }
          }
          for (const [key, val] of Object.entries(extras.queryParams)) {
            if (val === null || val === undefined) delete next[key];
            else next[key] = String(val);
          }
          queryParams$.next(convertToParamMap(next));
        }
        return true;
      });

    const compareDoc = timelineDoc({
      can_frames: [
        {
          at_ms: 100,
          network: 'J1939_CAN',
          id: 0x0cf00400,
          extended: true,
          dlc: 8,
          data: '000000581B000000',
        },
      ],
    });

    // 1. After compare toggle with mode=j1939&view=latest in URL, user switches toolbar back to raw/trace, then calls returnToLive()
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-before',
        compare: 'api/timeline/run-after',
        compareRole: 'before',
        at: '100',
        mode: 'j1939',
        view: 'latest',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-before').flush(JSON.stringify(compareDoc));
    await settle();
    expect(byId('mode-j1939')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('view-latest')?.getAttribute('aria-pressed')).toBe('true');

    byId('mode-raw')?.click();
    byId('view-trace')?.click();
    await settle();
    expect(byId('mode-raw')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('view-trace')?.getAttribute('aria-pressed')).toBe('true');

    byId('can-back-live')?.click();
    await settle();
    expect(mergeNavigate).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: null,
        compare: null,
        compareRole: null,
        at: null,
        mode: null,
        view: null,
      },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    expect(queryParams$.value.has('mode')).toBe(false);
    expect(queryParams$.value.has('view')).toBe(false);
    expect(byId('mode-raw')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('mode-j1939')?.getAttribute('aria-pressed')).toBe('false');
    expect(byId('view-trace')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('view-latest')?.getAttribute('aria-pressed')).toBe('false');

    // 2. Same setup followed by standalone file picker (onFileSelected) with 11-bit standard CAN frame
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-before',
        compare: 'api/timeline/run-after',
        compareRole: 'before',
        at: '100',
        mode: 'j1939',
        view: 'latest',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-before').flush(JSON.stringify(compareDoc));
    await settle();

    byId('mode-raw')?.click();
    byId('view-trace')?.click();
    await settle();

    const comp = fixture.componentInstance as unknown as {
      onFileSelected(ev: Event): Promise<void>;
    };
    const stdFrameFile = new File(
      [
        JSON.stringify(
          timelineDoc({
            can_frames: [
              { at_ms: 15, network: 'CAN1', id: 0x123, extended: false, dlc: 2, data: 'BEEF' },
            ],
          }),
        ),
      ],
      'std-only.timeline.json',
      { type: 'application/json' },
    );
    await comp.onFileSelected({
      target: {
        files: [stdFrameFile],
        value: 'std-only.timeline.json',
      } as unknown as HTMLInputElement,
    } as unknown as Event);
    await settle();

    expect(mergeNavigate).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: null,
        compare: null,
        compareRole: null,
        at: null,
        mode: null,
        view: null,
      },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    expect(queryParams$.value.has('mode')).toBe(false);
    expect(queryParams$.value.has('view')).toBe(false);
    expect(byId('mode-raw')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('view-trace')?.getAttribute('aria-pressed')).toBe('true');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('BE EF');
  });

  it('keeps After as src and Before as compare in standaloneTimelineHref for both compareRole=after and compareRole=before', async () => {
    const store = TestBed.inject(TimelineCompareStore);
    const frameDoc = timelineDoc({
      can_frames: [
        { at_ms: 100, network: 'CAN1', id: 0x201, extended: false, dlc: 2, data: '1234' },
      ],
    });

    // 1. compareRole=after (server × server) -> src=after, compare=before
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-after',
        compare: 'api/timeline/run-before',
        compareRole: 'after',
        at: '100',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-after').flush(JSON.stringify(frameDoc));
    await settle();
    expect(byId('can-open-timeline-tab')?.getAttribute('href')).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2Frun-after&compare=%2Fapi%2Ftimeline%2Frun-before&at=100&lang=ja',
    );

    // 2. compareRole=before (server × server) -> MUST keep src=after, compare=before (not inverted)
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-before',
        compare: 'api/timeline/run-after',
        compareRole: 'before',
        at: '100',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-before').flush(JSON.stringify(frameDoc));
    await settle();
    expect(byId('can-open-timeline-tab')?.getAttribute('href')).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2Frun-after&compare=%2Fapi%2Ftimeline%2Frun-before&at=100&lang=ja',
    );

    // 3. compareRole=before with local:before active & server peer -> hides standalone tab link (null)
    expect(store.setLocalText('local:before', frameDoc, 'before.timeline.json').ok).toBe(true);
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:before',
        compare: 'api/timeline/run-after',
        compareRole: 'before',
        at: '100',
      }),
    );
    await settle();
    expect(byId('can-open-timeline-tab')).toBeNull();

    // 4. compareRole=before with server active & local:after peer -> opens active server run only (no local:* param)
    expect(store.setLocalText('local:after', frameDoc, 'after.timeline.json').ok).toBe(true);
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-before',
        compare: 'local:after',
        compareRole: 'before',
        at: '100',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-before').flush(JSON.stringify(frameDoc));
    await settle();
    expect(byId('can-open-timeline-tab')?.getAttribute('href')).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2Frun-before&at=100&lang=ja',
    );
  });

  it('ignores invalid ?compare= values and degrades empty local:* slots without HTTP fetch', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    // 1. Invalid ?compare= is ignored with no compare toggle and no HTTP fetch for it
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-safe',
        compare: 'https://evil.example/api/timeline/1',
        compareRole: 'after',
      }),
    );
    await settle();
    httpMock.expectOne('api/timeline/run-safe').flush(
      JSON.stringify(
        timelineDoc({
          can_frames: [
            { at_ms: 10, network: 'CAN1', id: 0x100, extended: false, dlc: 1, data: '01' },
          ],
        }),
      ),
    );
    await settle();
    expect(byId('can-compare-toggle')).toBeNull();
    expect(httpMock.match((r) => r.url.includes('evil.example'))).toHaveLength(0);

    // 2. Empty local:after with surviving server compare falls back to the server run + shows notice banner
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        compare: 'api/timeline/run-surviving',
        compareRole: 'after',
      }),
    );
    await settle();
    expect(httpMock.match((r) => r.url.includes('local'))).toHaveLength(0);
    expect(byId('can-compare-reload-notice')).not.toBeNull();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: { timeline: 'api/timeline/run-surviving', compare: null, compareRole: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    httpMock.expectOne('api/timeline/run-surviving').flush(
      JSON.stringify(
        timelineDoc({
          can_frames: [
            { at_ms: 20, network: 'CAN1', id: 0x100, extended: false, dlc: 1, data: '02' },
          ],
        }),
      ),
    );
    await settle();
    expect(rows()).toHaveLength(1);

    // 3. Empty local:after with empty local:before degrades safely to live mode + notice banner
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
      }),
    );
    await settle();
    expect(httpMock.match((r) => r.url.includes('local'))).toHaveLength(0);
    expect(byId('can-compare-reload-notice')).not.toBeNull();
    expect(byId('can-replay-banner')).toBeNull();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: { timeline: null, compare: null, compareRole: null, at: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });
});

describe('CanPage replay focus, error banners, density buckets & sidecar warnings', () => {
  const harness = createCanPageHarness();
  const { el, byId, rows, settle, makeCanSession: makeSession } = harness;
  let fake: FakeWebSockets;
  let httpMock: HttpTestingController;
  let fixture: ComponentFixture<CanPage>;
  let queryParams$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  beforeEach(async () => {
    await harness.setup();
    ({ fake, httpMock, fixture, queryParams$ } = harness);
  });

  afterEach(() => {
    harness.teardown('full');
  });

  it('renders raw query error banner instead of 0 matching frames on HTTP 404/503 and recovers on retry (F-2)', async () => {
    const text = (id: string) => byId(id)?.textContent?.trim() ?? '';
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-raw-err' }));
    TestBed.tick();
    const retention = canRetention({ max_bytes: 1_048_576, total_frames: 6, latest_ms: 6.0 });
    const doc = canTimelineDoc({
      recorded_to_ms: 6,
      can_log: { format: 1, ...retention },
      can_frames: [],
    });
    httpMock.expectOne('api/timeline/run-raw-err').flush(JSON.stringify(doc));
    await settle();
    httpMock
      .expectOne('api/runs/run-raw-err/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('CAN0', 6)]));
    await settle();

    // Flush initial buckets + initial frames HTTP 503 failure (unfiltered) -> must render can-query-error, never blank or 0 matching
    httpMock
      .expectOne((r) => r.url.startsWith('api/runs/run-raw-err/can/buckets'))
      .flush(canBucketsPage(retention, 1, 6));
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
      .flush(
        canFramesPage(retention, {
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
        }),
      );
    await settle();
    expect(byId('can-query-error')).toBeNull();
    expect(queryParams$).toBeTruthy();
  });

  it('preserves ?at= focus on Raw & J1939 filter changes and hides off-window nearest highlight (F-3)', async () => {
    queryParams$.next(convertToParamMap({ timeline: 'api/timeline/run-f3', at: '250' }));
    TestBed.tick();
    const retention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 16_384,
      chunk_count: 2,
      total_frames: 4602,
      oldest_ms: 0,
      latest_ms: 460_000,
    });
    const doc = canTimelineDoc({
      recorded_to_ms: 460_000,
      can_log: { format: 1, ...retention },
      can_frames: [],
    });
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
    const mkJ1939 = (seq: number, atMs: number) =>
      canJ1939Message({
        seq,
        first_seq: seq,
        last_seq: seq,
        at_ns: BigInt(atMs * 1_000_000),
        at_ms: atMs,
        started_at_ns: BigInt(atMs * 1_000_000),
        started_at_ms: atMs,
        network: 'J1939_CAN',
        transport: 'single' as const,
        status: 'complete' as const,
        priority: 6,
        pgn: 0xff10,
        pgn_hex: '0xFF10',
        da_kind: 'none' as const,
        length: 2,
        expected_length: 2,
        data: '0807',
      });

    httpMock.expectOne('api/timeline/run-f3').flush(JSON.stringify(doc));
    await settle();
    httpMock
      .expectOne('api/runs/run-f3/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('J1939_CAN', 4602)]));
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 0, 460_000));
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [mkRaw(4, 200), mkRaw(5, 300)],
            has_more: true,
            cursor_seq: 5,
            total_chunks_in_range: 2,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/frames'))) {
      req.flush(
        canFramesPage(retention, {
          networks: ['J1939_CAN'],
          items: [mkRaw(3, 100)],
          has_more: true,
          cursor_seq: 3,
          total_chunks_in_range: 2,
        }),
      );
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
    rawFilterFrames.flush(
      canFramesPage(retention, {
        networks: ['J1939_CAN'],
        items: [mkRaw(4103, 410_100), mkRaw(4104, 410_200)],
        total_chunks_in_range: 2,
      }),
    );
    for (const bReq of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/buckets'))) {
      if (!bReq.cancelled) {
        bReq.flush(canBucketsPage(retention, 0, 460_000));
      }
    }
    await settle();
    for (const ctxReq of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/frames'))) {
      if (!ctxReq.cancelled) {
        ctxReq.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [mkRaw(4102, 410_000)],
            has_more: true,
            cursor_seq: 4102,
            total_chunks_in_range: 2,
          }),
        );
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
        req.flush(canBucketsPage(retention, 0, 460_000));
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [mkJ1939(5, 300)],
            has_more: true,
            cursor_at_ns: 300_000_000,
            cursor_seq: 5,
            total_chunks_in_range: 2,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/j1939/'))) {
      if (req.cancelled) continue;
      req.flush(
        canFramesPage(retention, {
          networks: ['J1939_CAN'],
          items: [mkJ1939(4, 200)],
          has_more: true,
          cursor_at_ns: 200_000_000,
          cursor_seq: 4,
          total_chunks_in_range: 2,
          skipped_non_j1939_frames: 0,
        }),
      );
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
    j1939FilterReq.flush(
      canFramesPage(retention, {
        networks: ['J1939_CAN'],
        items: [mkJ1939(5, 300)],
        has_more: true,
        cursor_at_ns: 300_000_000,
        cursor_seq: 5,
        total_chunks_in_range: 2,
        skipped_non_j1939_frames: 0,
      }),
    );
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-f3/can/j1939/'))) {
      if (req.cancelled) continue;
      req.flush(
        canFramesPage(retention, {
          networks: ['J1939_CAN'],
          items: [mkJ1939(4, 200)],
          has_more: true,
          cursor_at_ns: 200_000_000,
          cursor_seq: 4,
          total_chunks_in_range: 2,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();
    // Control: focusAtMs=250 IS inside [200..300] -> nearest J1939 row IS highlighted!
    expect(el().querySelectorAll('[data-focus-nearest="true"]').length).toBeGreaterThan(0);
  });

  it('refreshes density bar /can/buckets on filter and mode changes for <=4000 frame managed runs (F-5)', async () => {
    const ok = { ok: true, reason: null, message: null };
    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 7,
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

    const retention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 512,
      total_frames: 9,
      oldest_ms: 0,
      latest_ms: 800,
    });
    const flushBuckets = (req: { flush: (v: Record<string, unknown>) => void }) =>
      req.flush(canBucketsPage(retention, 0, 800));

    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-small-f5/can/'))) {
      if (req.request.url.includes('/summary')) {
        req.flush(canSummaryResponse(retention, [canNetSummary('J1939_CAN', 9)]));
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
        jReq.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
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
      canTimelineDoc({
        recorded_to_ms: 65_440,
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
      }),
      'sidecar_only.timeline.json',
    );
    expect(byId('can-banner-local-sidecar')).not.toBeNull();
    expect(text('can-banner-local-sidecar')).toContain('656');
    expect(text('can-banner-local-sidecar')).toContain('.canlog');
    expect(byId('can-banner-empty-recorded')).toBeNull();
    expect(byId('can-banner-not-recorded')).toBeNull();

    // 2. Partial inline preview (1 inline frame < 656 retained) also warns citing both 656 and 1
    await loadLocalFile(
      canTimelineDoc({
        recorded_to_ms: 65_440,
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
      }),
      'sidecar_partial.timeline.json',
    );
    expect(byId('can-banner-local-sidecar')).not.toBeNull();
    expect(text('can-banner-local-sidecar')).toContain('656');
    expect(text('can-banner-local-sidecar')).toContain('1');
    expect(text('can-banner-local-sidecar')).toContain('インラインプレビュー');
    expect(text('can-banner-local-sidecar')).not.toContain('見つかりません');

    // 2b. Full inline preview (1 inline frame == 1 retained) still indicates inline preview without claiming missing
    await loadLocalFile(
      canTimelineDoc({
        recorded_to_ms: 100,
        can_log: {
          format: 1,
          max_bytes: 67_108_864,
          total_frames: 1,
          retained_frames: 1,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: 1,
          oldest_ms: 10,
          latest_ms: 10,
        },
        can_frames: [{ at_ms: 10, network: 'CAN0', id: 0x100, dlc: 1, data: 'AA' }],
      }),
      'sidecar_complete_preview.timeline.json',
    );
    expect(byId('can-banner-local-sidecar')).not.toBeNull();
    expect(text('can-banner-local-sidecar')).toContain('インラインプレビュー');
    expect(text('can-banner-local-sidecar')).not.toContain('見つかりません');

    // 2c. Standalone local JSON with can_frames: [] and can_log total_frames=50, retained_frames=0, dropped_frames=50
    // MUST show the local sidecar preview banner (citing 50 frames) and MUST NOT falsely claim 0 frames were recorded.
    await loadLocalFile(
      canTimelineDoc({
        recorded_to_ms: 500,
        can_log: {
          format: 1,
          max_bytes: 1024,
          total_frames: 50,
          retained_frames: 0,
          dropped_frames: 50,
          untimed_dropped: 0,
        },
        can_frames: [],
      }),
      'sidecar_evicted_retained_zero.timeline.json',
    );
    expect(byId('can-banner-local-sidecar')).not.toBeNull();
    expect(text('can-banner-local-sidecar')).toContain('50');
    expect(text('can-banner-local-sidecar')).toContain('.canlog');
    expect(byId('can-banner-empty-recorded')).toBeNull();
    expect(byId('can-banner-not-recorded')).toBeNull();

    // 3. Control: inline timeline with NO can_log and empty can_frames: [] shows can-banner-empty-recorded, NOT sidecar banner
    await loadLocalFile(canTimelineDoc({ can_frames: [] }), 'empty_inline.timeline.json');
    expect(byId('can-banner-local-sidecar')).toBeNull();
    expect(byId('can-banner-empty-recorded')).not.toBeNull();

    // 4. Control: local timeline with empty can_log (total_frames == 0, retained_frames == 0) shows only can-banner-empty-recorded
    await loadLocalFile(
      canTimelineDoc({
        recorded_to_ms: 100,
        can_log: {
          format: 1,
          max_bytes: 1024,
          total_frames: 0,
          retained_frames: 0,
          dropped_frames: 0,
          untimed_dropped: 0,
        },
        can_frames: [],
      }),
      'empty_sidecar.timeline.json',
    );
    expect(byId('can-banner-empty-recorded')).not.toBeNull();
    expect(byId('can-banner-local-sidecar')).toBeNull();
  });

  it('does not auto-select an off-window Raw row when focusAtMs is outside the loaded page, and selects the target once its page loads', async () => {
    const retention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 16_384,
      chunk_count: 2,
      total_frames: 4602,
      oldest_ms: 0,
      latest_ms: 460_000,
    });
    const doc = canTimelineDoc({
      recorded_to_ms: 460_000,
      can_log: { format: 1, ...retention },
      can_frames: [],
    });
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
    httpMock
      .expectOne('api/runs/run-offwin-raw/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('J1939_CAN', 4602)]));
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-offwin-raw/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 0, 460_000));
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [mkRaw(4103, 410_100), mkRaw(4104, 410_200)],
            total_chunks_in_range: 2,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-raw/can/frames'),
    )) {
      req.flush(
        canFramesPage(retention, {
          networks: ['J1939_CAN'],
          items: [mkRaw(4102, 410_000)],
          has_more: true,
          cursor_seq: 4102,
          total_chunks_in_range: 2,
        }),
      );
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
    olderReq.flush(
      canFramesPage(retention, {
        networks: ['J1939_CAN'],
        items: [mkRaw(3, 200), mkRaw(4, 250), mkRaw(5, 300)],
        has_more: true,
        cursor_seq: 3,
        total_chunks_in_range: 2,
      }),
    );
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
    httpMock
      .expectOne('api/runs/run-offwin-raw-newer/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('J1939_CAN', 4602)]));
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-raw-newer/can/'),
    )) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 0, 460_000));
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [mkRaw(1, 100), mkRaw(2, 200)],
            has_more: true,
            cursor_seq: 2,
            total_chunks_in_range: 2,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-raw-newer/can/frames'),
    )) {
      req.flush(canFramesPage(retention, { networks: ['J1939_CAN'], total_chunks_in_range: 2 }));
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
    newerReq.flush(
      canFramesPage(retention, {
        networks: ['J1939_CAN'],
        items: [mkRaw(4102, 410_000), mkRaw(4103, 410_100), mkRaw(4104, 410_200)],
        total_chunks_in_range: 2,
      }),
    );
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
    const retention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 16_384,
      chunk_count: 2,
      total_frames: 4602,
      oldest_ms: 0,
      latest_ms: 460_000,
    });
    const doc = canTimelineDoc({
      recorded_to_ms: 460_000,
      can_log: { format: 1, ...retention },
      can_frames: [],
    });
    const mkJ1939 = (seq: number, atMs: number) =>
      canJ1939Message({
        seq,
        first_seq: seq,
        last_seq: seq,
        at_ns: BigInt(atMs * 1_000_000),
        at_ms: atMs,
        started_at_ns: BigInt(atMs * 1_000_000),
        started_at_ms: atMs,
        network: 'J1939_CAN',
        transport: 'single' as const,
        status: 'complete' as const,
        priority: 6,
        pgn: 0xff10,
        pgn_hex: '0xFF10',
        da_kind: 'none' as const,
        length: 2,
        expected_length: 2,
        data: '2602',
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
    httpMock
      .expectOne('api/runs/run-offwin-j1939/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('J1939_CAN', 4602)]));
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-offwin-j1939/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 0, 460_000));
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [mkJ1939(4103, 410_100), mkJ1939(4104, 410_200)],
            cursor_at_ns: null,
            total_chunks_in_range: 2,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-j1939/can/j1939/messages'),
    )) {
      req.flush(
        canFramesPage(retention, {
          networks: ['J1939_CAN'],
          items: [mkJ1939(4102, 410_000)],
          has_more: true,
          cursor_at_ns: 410_000_000_000,
          cursor_seq: 4102,
          total_chunks_in_range: 2,
          skipped_non_j1939_frames: 0,
        }),
      );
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
    olderReq.flush(
      canFramesPage(retention, {
        networks: ['J1939_CAN'],
        items: [mkJ1939(3, 200), mkJ1939(4, 250), mkJ1939(5, 300)],
        has_more: true,
        cursor_at_ns: 200_000_000,
        cursor_seq: 3,
        total_chunks_in_range: 2,
        skipped_non_j1939_frames: 0,
      }),
    );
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
    httpMock
      .expectOne('api/runs/run-offwin-j1939-newer/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('J1939_CAN', 4602)]));
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-j1939-newer/can/'),
    )) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 0, 460_000));
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [mkJ1939(1, 100), mkJ1939(2, 200)],
            has_more: true,
            cursor_at_ns: 200_000_000,
            cursor_seq: 2,
            total_chunks_in_range: 2,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-offwin-j1939-newer/can/j1939/messages'),
    )) {
      req.flush(
        canFramesPage(retention, {
          networks: ['J1939_CAN'],
          cursor_at_ns: null,
          total_chunks_in_range: 2,
          skipped_non_j1939_frames: 0,
        }),
      );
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
    newerReq.flush(
      canFramesPage(retention, {
        networks: ['J1939_CAN'],
        items: [mkJ1939(4102, 410_000), mkJ1939(4103, 410_100), mkJ1939(4104, 410_200)],
        cursor_at_ns: null,
        total_chunks_in_range: 2,
        skipped_non_j1939_frames: 0,
      }),
    );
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
    const retention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 256,
      total_frames: 4,
      oldest_ms: 50,
      latest_ms: 250,
    });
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
      JSON.stringify(
        canTimelineDoc({
          file: 'cursor-replay.yaml',
          recorded_to_ms: 400,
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
      ),
    );
    await settle();

    httpMock
      .expectOne('api/runs/run-cursor/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('CAN1', 4)]));
    await settle();

    const bucketsResp = canBucketsPage(retention, 0, 300, {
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
    });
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
        req.flush(
          canFramesPage(retention, {
            items: req.request.url.includes('direction=backward')
              ? items.slice(0, 2)
              : items.slice(2),
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-cursor/can/frames'))) {
      req.flush(
        canFramesPage(retention, {
          items: req.request.url.includes('direction=backward')
            ? items.slice(0, 2)
            : items.slice(2),
        }),
      );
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
      req.flush(canFramesPage(retention, { items }));
    }
    await settle();
    expect(byId('can-inspector')).toBeNull();
    expect(byId('can-fault-banner')).toBeNull();

    // jumpToBucketMs(150) -> moves replayCursorAtMs into [100, 200) rx fault without selecting a row
    bars[1].click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-cursor/can/frames'))) {
      req.flush(canFramesPage(retention, { items }));
    }
    await settle();
    expect(byId('can-inspector')).toBeNull();
    expect(byId('can-fault-banner')?.getAttribute('data-tap-asymmetry')).toBe('true');
  });

  it('preserves J1939 tab and inspected 800 ms virtual time across Before/After switches without jumping to ~100 ms when target has no matching frame', async () => {
    const navSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const afterRetention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 8_192,
      chunk_count: 1,
      total_frames: 20,
      oldest_ms: 0,
      latest_ms: 900,
    });
    const beforeShortRetention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 2_048,
      chunk_count: 1,
      total_frames: 4,
      oldest_ms: 0,
      latest_ms: 100,
    });
    const afterDoc = canTimelineDoc({
      recorded_to_ms: 900,
      can_log: { format: 1, ...afterRetention },
      can_frames: [],
      scenario: {
        name: 'recovery',
        file: 'scenarios/recovery.yaml',
        status: 'failed',
        over_at_ms: 810,
      },
    });
    const beforeShortDoc = canTimelineDoc({
      recorded_to_ms: 100,
      can_log: { format: 1, ...beforeShortRetention },
      can_frames: [],
      scenario: {
        name: 'recovery',
        file: 'scenarios/recovery.yaml',
        status: 'passed',
        over_at_ms: 100,
      },
    });
    const mkMsg = (seq: number, atMs: number, data: string) =>
      canJ1939Message({
        seq,
        first_seq: seq,
        last_seq: seq,
        at_ns: BigInt(atMs * 1_000_000),
        at_ms: atMs,
        started_at_ns: BigInt(atMs * 1_000_000),
        started_at_ms: atMs,
        network: 'J1939_CAN',
        transport: 'single' as const,
        status: 'complete' as const,
        priority: 6,
        pgn: 0xfeee,
        pgn_hex: '0xFEEE',
        da_kind: 'none' as const,
        length: 8,
        expected_length: 8,
        data,
      });

    // 1. Open After at failure time 810 ms (Raw CAN tab)
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-after-810',
        compare: 'api/timeline/run-before-short',
        compareRole: 'after',
        at: '810',
      }),
    );
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-after-810').flush(JSON.stringify(afterDoc));
    await settle();
    httpMock
      .expectOne('api/runs/run-after-810/can/summary')
      .flush(canSummaryResponse(afterRetention, [canNetSummary('J1939_CAN', 20)]));
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-after-810/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(afterRetention, 0, 900));
      } else {
        req.flush(
          canFramesPage(afterRetention, {
            networks: ['J1939_CAN'],
            items: [
              {
                seq: 18,
                at_ns: 800_000_000,
                at_ms: 800,
                network: 'J1939_CAN',
                id: 0x18feee00,
                id_hex: '0x18FEEE00',
                extended: true,
                dlc: 8,
                data: '5000000000000000',
                rtr: false,
                fd: false,
                j1939: null,
              },
              {
                seq: 19,
                at_ns: 810_000_000,
                at_ms: 810,
                network: 'J1939_CAN',
                id: 0x18feee00,
                id_hex: '0x18FEEE00',
                extended: true,
                dlc: 8,
                data: '5A00000000000000',
                rtr: false,
                fd: false,
                j1939: null,
              },
            ],
          }),
        );
      }
    }
    await settle();

    // 2. Switch to J1939 tab and inspect the 800 ms recovery frame
    byId('mode-j1939')!.click();
    await settle();
    const afterMsgs = [
      mkMsg(2, 100, '3C00000000000000'),
      mkMsg(18, 800, '5000000000000000'),
      mkMsg(19, 810, '5A00000000000000'),
    ];
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-after-810/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(afterRetention, 0, 900));
      } else if (req.request.url.includes('/j1939/messages')) {
        req.flush(
          canFramesPage(afterRetention, {
            networks: ['J1939_CAN'],
            items: [afterMsgs[2]],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    // Flush backward contextBefore scan for jumpJ1939ToTime(810)
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-after-810/can/j1939/messages'),
    )) {
      req.flush(
        canFramesPage(afterRetention, {
          networks: ['J1939_CAN'],
          items: [afterMsgs[0], afterMsgs[1]],
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-after-810/can/j1939/messages/'),
    )) {
      req.flush({
        retention: afterRetention,
        message: afterMsgs[2],
        frames: [],
        evicted: false,
        partial_frames_evicted: false,
      });
    }
    await settle();

    // User clicks the 800 ms recovery frame
    const row800 = rows().find((r) => r.getAttribute('data-seq') === '18');
    expect(row800).toBeTruthy();
    row800!.click();
    await settle();
    httpMock.expectOne('api/runs/run-after-810/can/j1939/messages/18').flush({
      retention: afterRetention,
      message: afterMsgs[1],
      frames: [],
      evicted: false,
      partial_frames_evicted: false,
    });
    await settle();
    expect(byId('inspector-j1939-time')?.textContent?.trim()).toBe('800.000');

    // 3. Switch to Before -> carries at=800, mode=j1939, view=trace
    byId('can-compare-before')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/run-before-short',
        compare: 'api/timeline/run-after-810',
        compareRole: 'before',
        mode: 'j1939',
        view: 'trace',
        at: 800,
      },
    });

    // Router applies Before params; Before only has frames up to 100 ms (no frame near 800 ms)
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-before-short',
        compare: 'api/timeline/run-after-810',
        compareRole: 'before',
        mode: 'j1939',
        view: 'trace',
        at: '800',
      }),
    );
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-before-short').flush(JSON.stringify(beforeShortDoc));
    await settle();
    httpMock
      .expectOne('api/runs/run-before-short/can/summary')
      .flush(canSummaryResponse(beforeShortRetention, [canNetSummary('J1939_CAN', 4)]));
    await settle();
    const beforeMsgs = [mkMsg(1, 50, '3800000000000000'), mkMsg(2, 100, '3C00000000000000')];
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-before-short/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(beforeShortRetention, 0, 100));
      } else if (req.request.url.includes('/j1939/messages')) {
        if (req.request.url.includes('direction=forward')) {
          req.flush(
            canFramesPage(beforeShortRetention, {
              networks: ['J1939_CAN'],
              items: [],
              cursor_at_ns: null,
              skipped_non_j1939_frames: 0,
            }),
          );
        } else {
          req.flush(
            canFramesPage(beforeShortRetention, {
              networks: ['J1939_CAN'],
              items: beforeMsgs,
              cursor_at_ns: null,
              skipped_non_j1939_frames: 0,
            }),
          );
        }
      }
    }
    await settle();
    // Flush backward fallback if dispatched on next tick
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-before-short/can/j1939/messages'),
    )) {
      req.flush(
        canFramesPage(beforeShortRetention, {
          networks: ['J1939_CAN'],
          items: beforeMsgs,
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();

    // MUST stay on J1939 tab with focus at 800 ms, MUST NOT highlight or auto-select the 100 ms row!
    expect(byId('mode-j1939')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('can-focus-badge')?.textContent).toContain('800.000');
    expect(byId('can-focus-no-match')).not.toBeNull();
    expect(rows().some((r) => r.getAttribute('data-focus-nearest') === 'true')).toBe(false);
    expect(byId('can-inspector')).toBeNull();
    httpMock.expectNone('api/runs/run-before-short/can/j1939/messages/2');

    // 4. Toggling back to After MUST STILL preserve at=800 and mode=j1939 (NOT drift to 100 ms!)
    byId('can-compare-after')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/run-after-810',
        compare: 'api/timeline/run-before-short',
        compareRole: 'after',
        mode: 'j1939',
        view: 'trace',
        at: 800,
      },
    });
  });

  it('does not drift focusAtMs when toggling Before ⇄ After across slightly offset auto-selected frames', async () => {
    const navSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const store = TestBed.inject(TimelineCompareStore);
    store.setLocalText(
      'local:after',
      canTimelineDoc({
        recorded_to_ms: 900,
        can_frames: [
          {
            at_ms: 100,
            network: 'J1939_CAN',
            id: 0x18feee00,
            extended: true,
            dlc: 8,
            data: '3C00000000000000',
          },
          {
            at_ms: 800,
            network: 'J1939_CAN',
            id: 0x18feee00,
            extended: true,
            dlc: 8,
            data: '5000000000000000',
          },
        ],
      }),
      'after.timeline.json',
    );
    store.setLocalText(
      'local:before',
      canTimelineDoc({
        recorded_to_ms: 900,
        can_frames: [
          {
            at_ms: 100,
            network: 'J1939_CAN',
            id: 0x18feee00,
            extended: true,
            dlc: 8,
            data: '3C00000000000000',
          },
          {
            at_ms: 790,
            network: 'J1939_CAN',
            id: 0x18feee00,
            extended: true,
            dlc: 8,
            data: '4E00000000000000',
          },
        ],
      }),
      'before.timeline.json',
    );

    queryParams$.next(
      convertToParamMap({
        timeline: 'local:before',
        compare: 'local:after',
        compareRole: 'before',
        mode: 'j1939',
        view: 'trace',
        at: '800',
      }),
    );
    await settle();

    // Auto-selects Before's nearby 790 ms frame (within proximity), but toggling back to After preserves at=800
    expect(byId('inspector-time')?.textContent?.trim()).toBe('790.000');
    expect(byId('can-focus-no-match')).toBeNull();
    byId('can-compare-after')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
        mode: 'j1939',
        view: 'trace',
        at: 800,
      },
    });
  });

  it('does not overwrite replayCursorAtMs on J1939 focus auto-select when closing inspector or switching to Raw tab', async () => {
    const navSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const beforeRetention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 2_048,
      chunk_count: 1,
      total_frames: 2,
      oldest_ms: 0,
      latest_ms: 600,
    });
    const beforeDoc = canTimelineDoc({
      recorded_to_ms: 600,
      can_log: { format: 1, ...beforeRetention },
      can_frames: [],
      scenario: {
        name: 'recovery',
        file: 'scenarios/recovery.yaml',
        status: 'passed',
        over_at_ms: 600,
      },
    });
    const msg600 = canJ1939Message({
      seq: 5,
      first_seq: 5,
      last_seq: 5,
      at_ns: 600_000_000n,
      at_ms: 600,
      started_at_ns: 600_000_000n,
      started_at_ms: 600,
      network: 'J1939_CAN',
      transport: 'single' as const,
      status: 'complete' as const,
      priority: 6,
      pgn: 0xfeee,
      pgn_hex: '0xFEEE',
      da_kind: 'none' as const,
      length: 8,
      expected_length: 8,
      data: '5000000000000000',
    });

    // Open Before at carried focus at=800 in J1939 mode (nearest J1939 message is at 600 ms, within 250 ms)
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-before-600',
        compare: 'api/timeline/run-after-800',
        compareRole: 'before',
        mode: 'j1939',
        view: 'trace',
        at: '800',
      }),
    );
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-before-600').flush(JSON.stringify(beforeDoc));
    await settle();
    httpMock
      .expectOne('api/runs/run-before-600/can/summary')
      .flush(canSummaryResponse(beforeRetention, [canNetSummary('J1939_CAN', 2)]));
    await settle();
    for (const req of httpMock
      .match((r) => r.url.startsWith('api/runs/run-before-600/can/'))
      .filter((t) => !t.cancelled)) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(beforeRetention, 0, 600));
      } else if (req.request.url.includes('/j1939/messages')) {
        if (req.request.url.includes('direction=forward')) {
          req.flush(
            canFramesPage(beforeRetention, {
              networks: ['J1939_CAN'],
              items: [],
              cursor_at_ns: null,
              skipped_non_j1939_frames: 0,
            }),
          );
        } else {
          req.flush(
            canFramesPage(beforeRetention, {
              networks: ['J1939_CAN'],
              items: [msg600],
              cursor_at_ns: null,
              skipped_non_j1939_frames: 0,
            }),
          );
        }
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-before-600/can/j1939/messages'),
    )) {
      if (req.request.url.endsWith('/5')) {
        req.flush({
          retention: beforeRetention,
          message: msg600,
          frames: [],
          evicted: false,
          partial_frames_evicted: false,
        });
      } else {
        req.flush(
          canFramesPage(beforeRetention, {
            networks: ['J1939_CAN'],
            items: [msg600],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match('api/runs/run-before-600/can/j1939/messages/5')) {
      req.flush({
        retention: beforeRetention,
        message: msg600,
        frames: [],
        evicted: false,
        partial_frames_evicted: false,
      });
    }
    await settle();

    // 600 ms message was auto-selected by focus (800 ms)
    expect(byId('inspector-j1939-time')?.textContent?.trim()).toBe('600.000');

    // (A) Close inspector -> toggling to After MUST preserve at=800 (NOT drift to 600)
    byId('inspector-close')!.click();
    await settle();
    expect(byId('can-inspector')).toBeNull();
    byId('can-compare-after')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/run-after-800',
        compare: 'api/timeline/run-before-600',
        compareRole: 'after',
        mode: 'j1939',
        view: 'trace',
        at: 800,
      },
    });

    // (B) Switch to Raw tab (clears incompatible J1939 selection) -> toggling to After MUST preserve at=800
    byId('mode-raw')!.click();
    await settle();
    for (const req of httpMock
      .match((r) => r.url.startsWith('api/runs/run-before-600/can/'))
      .filter((t) => !t.cancelled)) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(beforeRetention, 0, 600));
      } else {
        req.flush(canFramesPage(beforeRetention, { networks: ['J1939_CAN'], items: [] }));
      }
    }
    await settle();
    byId('can-compare-after')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/run-after-800',
        compare: 'api/timeline/run-before-600',
        compareRole: 'after',
        mode: 'raw',
        view: 'trace',
        at: 800,
      },
    });

    // Control: manually clicking the 600 ms J1939 row DOES update replayCursorAtMs to 600
    byId('mode-j1939')!.click();
    await settle();
    for (const req of httpMock
      .match((r) => r.url.startsWith('api/runs/run-before-600/can/'))
      .filter((t) => !t.cancelled)) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(beforeRetention, 0, 600));
      } else if (req.request.url.includes('direction=forward')) {
        req.flush(
          canFramesPage(beforeRetention, {
            networks: ['J1939_CAN'],
            items: [],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      } else {
        req.flush(
          canFramesPage(beforeRetention, {
            networks: ['J1939_CAN'],
            items: [msg600],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-before-600/can/j1939/messages'),
    )) {
      req.flush(
        canFramesPage(beforeRetention, {
          networks: ['J1939_CAN'],
          items: [msg600],
          cursor_at_ns: null,
          skipped_non_j1939_frames: 0,
        }),
      );
    }
    await settle();
    const row600 = rows().find((r) => r.getAttribute('data-seq') === '5');
    expect(row600).toBeTruthy();
    row600!.click();
    await settle();
    for (const req of httpMock.match('api/runs/run-before-600/can/j1939/messages/5')) {
      req.flush({
        retention: beforeRetention,
        message: msg600,
        frames: [],
        evicted: false,
        partial_frames_evicted: false,
      });
    }
    await settle();
    byId('inspector-close')!.click();
    await settle();
    byId('can-compare-after')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/run-after-800',
        compare: 'api/timeline/run-before-600',
        compareRole: 'after',
        mode: 'j1939',
        view: 'trace',
        at: 600,
      },
    });
  });

  it('clears stale Raw CAN auto-selection when focus moves to a timestamp with no nearby frame and carries the new focus time', async () => {
    const navSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const store = TestBed.inject(TimelineCompareStore);
    store.setLocalText(
      'local:after',
      canTimelineDoc({
        recorded_to_ms: 900,
        scenario: {
          name: 'late-fail',
          file: 'scenarios/late-fail.yaml',
          status: 'failed',
          failed_at_ms: 800,
        },
        can_frames: [
          {
            at_ms: 100,
            network: 'CAN0',
            id: 0x100,
            dlc: 2,
            data: '1122',
          },
        ],
      }),
      'after.timeline.json',
    );
    store.setLocalText(
      'local:before',
      canTimelineDoc({
        recorded_to_ms: 900,
        can_frames: [
          {
            at_ms: 100,
            network: 'CAN0',
            id: 0x100,
            dlc: 2,
            data: '1122',
          },
          {
            at_ms: 800,
            network: 'CAN0',
            id: 0x100,
            dlc: 2,
            data: '3344',
          },
        ],
      }),
      'before.timeline.json',
    );

    // 1. Open Raw CAN at ?at=100 -> auto-selects the 100 ms row
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
        mode: 'raw',
        view: 'trace',
        at: '100',
      }),
    );
    await settle();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('100.000');

    // 2. Move focus via URL to ?at=800 (no nearby frame within 250 ms)
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
        mode: 'raw',
        view: 'trace',
        at: '800',
      }),
    );
    await settle();
    expect(byId('can-focus-badge')?.textContent).toContain('800.000');
    expect(byId('can-focus-no-match')).not.toBeNull();
    expect(byId('can-inspector')).toBeNull();

    // Before/After switch MUST carry 800 ms (NOT stale 100 ms)
    byId('can-compare-before')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'local:before',
        compare: 'local:after',
        compareRole: 'before',
        mode: 'raw',
        view: 'trace',
        at: 800,
      },
    });

    // 3. Re-focus at 100 ms (auto-selects 100 ms), then click Failure Time button (800 ms)
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
        mode: 'raw',
        view: 'trace',
        at: '100',
      }),
    );
    await settle();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('100.000');

    byId('can-replay-failure-btn')!.click();
    await settle();
    expect(byId('can-focus-badge')?.textContent).toContain('800.000');
    expect(byId('can-focus-no-match')).not.toBeNull();
    expect(byId('can-inspector')).toBeNull();

    byId('can-compare-before')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'local:before',
        compare: 'local:after',
        compareRole: 'before',
        mode: 'raw',
        view: 'trace',
        at: 800,
      },
    });
  });

  it('carries manually selected Raw constituent frame time (750 ms) to both Before/After switch and Return to Timeline after J1939 focus auto-select (~800 ms)', async () => {
    const navSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const retention = canRetention({
      max_bytes: 1_048_576,
      retained_bytes: 4_096,
      chunk_count: 1,
      total_frames: 6,
      oldest_ms: 700,
      latest_ms: 850,
    });
    const afterDoc = canTimelineDoc({
      recorded_to_ms: 900,
      can_log: { format: 1, ...retention },
      can_frames: [],
      scenario: {
        name: 'tp-constituent',
        file: 'scenarios/tp.yaml',
        status: 'failed',
        over_at_ms: 800,
      },
    });
    const msg800 = canJ1939Message({
      seq: 20,
      first_seq: 18,
      last_seq: 20,
      at_ns: 800_000_000n,
      at_ms: 800,
      started_at_ns: 750_000_000n,
      started_at_ms: 750,
      network: 'J1939_CAN',
      transport: 'bam' as const,
      status: 'complete' as const,
      priority: 6,
      pgn: 0xfeca,
      pgn_hex: '0xFECA',
      da_kind: 'global' as const,
      length: 10,
      expected_length: 10,
      data: '0102030405060708090A',
    });
    const constituent750 = {
      frame: {
        seq: 18,
        at_ns: 750_000_000,
        at_ms: 750,
        network: 'J1939_CAN',
        id: 0x1cecff00,
        id_hex: '0x1CECFF00',
        extended: true,
        dlc: 8,
        data: '200A0002FFCAFE00',
        rtr: false,
        fd: false,
        j1939: null,
      },
      role: 'bam',
      tp_seq: null,
      retransmit: false,
      conflicting: false,
      bad_packet: false,
      from_responder: false,
      direction: 'initiator',
    };
    const frame800 = {
      seq: 20,
      at_ns: 800_000_000,
      at_ms: 800,
      network: 'J1939_CAN',
      id: 0x1cebff00,
      id_hex: '0x1CEBFF00',
      extended: true,
      dlc: 8,
      data: '0208090AFFFFFFFF',
      rtr: false,
      fd: false,
      j1939: null,
    };

    // 1. Open After in J1939 mode at ?at=800 -> auto-selects the 800 ms J1939 message
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-after-tp',
        compare: 'api/timeline/run-before-tp',
        compareRole: 'after',
        mode: 'j1939',
        view: 'trace',
        at: '800',
      }),
    );
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-after-tp').flush(JSON.stringify(afterDoc));
    await settle();
    httpMock
      .expectOne('api/runs/run-after-tp/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('J1939_CAN', 6)]));
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-after-tp/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 700, 850));
      } else if (req.request.url.includes('/j1939/messages')) {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: req.request.url.includes('direction=forward') ? [msg800] : [],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) =>
      r.url.startsWith('api/runs/run-after-tp/can/j1939/messages'),
    )) {
      if (req.request.url.endsWith('/20')) {
        req.flush({
          retention,
          networks: ['J1939_CAN'],
          found: true,
          message: msg800,
          frames: [constituent750],
          evicted: false,
          partial_frames_evicted: false,
        });
      } else {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [],
            cursor_at_ns: null,
            skipped_non_j1939_frames: 0,
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match('api/runs/run-after-tp/can/j1939/messages/20')) {
      req.flush({
        retention,
        networks: ['J1939_CAN'],
        found: true,
        message: msg800,
        frames: [constituent750],
        evicted: false,
        partial_frames_evicted: false,
      });
    }
    await settle();
    expect(byId('inspector-j1939-time')?.textContent?.trim()).toBe('800.000');

    // 2. User manually clicks the 750 ms Raw constituent frame
    byId('inspector-j1939-frame-row')!.click();
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-after-tp/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 700, 850));
      } else if (req.request.url.includes('/frames')) {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [constituent750.frame, frame800],
          }),
        );
      }
    }
    await settle();
    expect(byId('mode-raw')?.getAttribute('aria-pressed')).toBe('true');
    expect(byId('inspector-time')?.textContent?.trim()).toBe('750.000');

    // 3. Before/After comparison switch MUST carry 750 ms (NOT 800 ms) and auto-open inspector on Before & After
    byId('can-compare-before')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/run-before-tp',
        compare: 'api/timeline/run-after-tp',
        compareRole: 'before',
        mode: 'raw',
        view: 'trace',
        at: 750,
      },
    });

    const beforeRetention = canRetention({
      chunk_count: 1,
      total_frames: 2,
      retained_frames: 2,
      oldest_ms: 700,
      latest_ms: 760,
    });
    const beforeDoc = canTimelineDoc({
      recorded_to_ms: 800,
      can_log: { format: 1, ...beforeRetention },
      can_frames: [],
      scenario: {
        name: 'tp-constituent-before',
        file: 'scenarios/tp.yaml',
        status: 'passed',
        over_at_ms: 800,
      },
    });
    const beforeFrame700 = {
      ...constituent750.frame,
      seq: 1,
      at_ns: 700_000_000,
      at_ms: 700,
    };
    const beforeFrame760 = {
      ...constituent750.frame,
      seq: 2,
      at_ns: 760_000_000,
      at_ms: 760,
    };

    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-before-tp',
        compare: 'api/timeline/run-after-tp',
        compareRole: 'before',
        mode: 'raw',
        view: 'trace',
        at: '750',
      }),
    );
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-before-tp').flush(JSON.stringify(beforeDoc));
    await settle();
    httpMock
      .expectOne('api/runs/run-before-tp/can/summary')
      .flush(canSummaryResponse(beforeRetention, [canNetSummary('J1939_CAN', 2)]));
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-before-tp/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(beforeRetention, 700, 760));
      } else if (req.request.url.includes('/frames')) {
        req.flush(
          canFramesPage(beforeRetention, {
            networks: ['J1939_CAN'],
            items: [beforeFrame700, beforeFrame760],
          }),
        );
      }
    }
    await settle();
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('760.000');

    // 4. Switching back to After MUST carry 750 ms (no drift to 760 or 800) and auto-open 750.000
    byId('can-compare-after')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/run-after-tp',
        compare: 'api/timeline/run-before-tp',
        compareRole: 'after',
        mode: 'raw',
        view: 'trace',
        at: 750,
      },
    });
    queryParams$.next(
      convertToParamMap({
        timeline: 'api/timeline/run-after-tp',
        compare: 'api/timeline/run-before-tp',
        compareRole: 'after',
        mode: 'raw',
        view: 'trace',
        at: '750',
      }),
    );
    TestBed.tick();
    httpMock.expectOne('api/timeline/run-after-tp').flush(JSON.stringify(afterDoc));
    await settle();
    httpMock
      .expectOne('api/runs/run-after-tp/can/summary')
      .flush(canSummaryResponse(retention, [canNetSummary('J1939_CAN', 6)]));
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-after-tp/can/'))) {
      if (req.request.url.includes('/buckets')) {
        req.flush(canBucketsPage(retention, 700, 850));
      } else if (req.request.url.includes('/frames')) {
        req.flush(
          canFramesPage(retention, {
            networks: ['J1939_CAN'],
            items: [constituent750.frame, frame800],
          }),
        );
      }
    }
    await settle();
    for (const req of httpMock.match((r) => r.url.startsWith('api/runs/run-after-tp/can/frames'))) {
      req.flush(
        canFramesPage(retention, {
          networks: ['J1939_CAN'],
          items: [],
        }),
      );
    }
    await settle();
    expect(byId('can-inspector')).not.toBeNull();
    expect(byId('inspector-time')?.textContent?.trim()).toBe('750.000');

    // 5. Return to Timeline MUST ALSO carry 750 ms (NOT 800 ms or 760 ms)
    byId('can-return-timeline')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/'], {
      queryParams: {
        timeline: 'api/timeline/run-after-tp',
        compare: 'api/timeline/run-before-tp',
        at: 750,
      },
    });
  });

  it('shows focus-no-match independently of local sidecar banner when all can_log frames are inline, and suppresses it when inline frames are partial or dropped', async () => {
    const store = TestBed.inject(TimelineCompareStore);

    // 1. Complete inline (1/1 frame at 100 ms, dropped_frames=0), focus at 800 ms -> focus-no-match MUST be shown
    store.setLocalText(
      'local:after',
      canTimelineDoc({
        recorded_to_ms: 900,
        can_log: {
          format: 1,
          max_bytes: 1_048_576,
          total_frames: 1,
          retained_frames: 1,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: 1,
          oldest_ms: 100,
          latest_ms: 100,
        },
        can_frames: [{ at_ms: 100, network: 'CAN0', id: 0x100, dlc: 1, data: 'AA' }],
      }),
      'complete_inline.timeline.json',
    );
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        mode: 'raw',
        view: 'trace',
        at: '800',
      }),
    );
    await settle();
    expect(byId('can-focus-badge')?.textContent).toContain('800.000');
    expect(byId('can-focus-no-match')).not.toBeNull();

    // 2. Partial inline (1 inline frame < 10 retained in sidecar), focus at 800 ms -> NO unqualified focus-no-match
    store.setLocalText(
      'local:after',
      canTimelineDoc({
        recorded_to_ms: 900,
        can_log: {
          format: 1,
          max_bytes: 1_048_576,
          total_frames: 10,
          retained_frames: 10,
          dropped_frames: 0,
          untimed_dropped: 0,
          oldest_seq: 1,
          latest_seq: 10,
          oldest_ms: 100,
          latest_ms: 850,
        },
        can_frames: [{ at_ms: 100, network: 'CAN0', id: 0x100, dlc: 1, data: 'AA' }],
      }),
      'partial_inline.timeline.json',
    );
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        mode: 'raw',
        view: 'trace',
        at: '800',
      }),
    );
    await settle();
    expect(byId('can-banner-local-sidecar')).not.toBeNull();
    expect(byId('can-focus-no-match')).toBeNull();

    // 3. Dropped frames in sidecar (1 inline == 1 retained, but total_frames=10 / dropped_frames=9), focus at 800 ms -> NO unqualified focus-no-match
    store.setLocalText(
      'local:after',
      canTimelineDoc({
        recorded_to_ms: 900,
        can_log: {
          format: 1,
          max_bytes: 1_048_576,
          total_frames: 10,
          retained_frames: 1,
          dropped_frames: 9,
          untimed_dropped: 0,
          oldest_seq: 10,
          latest_seq: 10,
          oldest_ms: 100,
          latest_ms: 100,
        },
        can_frames: [{ at_ms: 100, network: 'CAN0', id: 0x100, dlc: 1, data: 'AA' }],
      }),
      'dropped_inline.timeline.json',
    );
    queryParams$.next(
      convertToParamMap({
        timeline: 'local:after',
        mode: 'raw',
        view: 'trace',
        at: '800',
      }),
    );
    await settle();
    expect(byId('can-focus-no-match')).toBeNull();
  });
});
