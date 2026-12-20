import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Provider } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import type { CanJ1939MessageItem } from '@vehicle-sil/gui-client';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { CanPage } from './can-page';

export type CanHttpVerifyMode = 'none' | 'app-and-codecs' | 'full';

export interface CanPageHarnessSetupOptions {
  withActivatedRoute?: boolean;
  extraProviders?: readonly Provider[];
}

export interface CodecListItemFixture {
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
}

/** Shared TestBed, HTTP/WS mock, DOM, and codec-session harness for `CanPage` specs. */
export class CanPageHarness {
  fake!: FakeWebSockets;
  httpMock!: HttpTestingController;
  fixture!: ComponentFixture<CanPage>;
  queryParams$!: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  async setup(options: CanPageHarnessSetupOptions = {}): Promise<void> {
    const { withActivatedRoute = true, extraProviders = [] } = options;
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    this.fake = new FakeWebSockets();
    this.queryParams$ = new BehaviorSubject(convertToParamMap({}));
    const activatedRouteStub = {
      queryParamMap: this.queryParams$.asObservable(),
      get snapshot() {
        return { queryParamMap: queryParamsValue() };
      },
    };
    const queryParamsValue = () => this.queryParams$.value;
    await TestBed.configureTestingModule({
      imports: [CanPage],
      providers: [
        provideRouter([]),
        ...(withActivatedRoute ? [{ provide: ActivatedRoute, useValue: activatedRouteStub }] : []),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: this.fake.factory },
        ...extraProviders,
      ],
    }).compileComponents();
    this.httpMock = TestBed.inject(HttpTestingController);
    this.fixture = TestBed.createComponent(CanPage);
    TestBed.tick();
  }

  teardown(verifyHttp: CanHttpVerifyMode = 'full'): void {
    if (verifyHttp === 'app-and-codecs') {
      this.httpMock.match((req) => req.url === 'api/app' || req.url === 'api/can-codecs');
      this.httpMock.verify();
    } else if (verifyHttp === 'full') {
      this.httpMock.match(
        (req) =>
          req.url === 'api/app' ||
          req.url === 'api/can-codecs' ||
          req.url === 'api/can-codecs/decode-batch' ||
          req.url.startsWith('api/runs/'),
      );
      this.httpMock.verify();
    }
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  }

  readonly el = (): HTMLElement => this.fixture.nativeElement as HTMLElement;

  readonly byId = <T extends HTMLElement = HTMLElement>(testId: string): T | null =>
    this.el().querySelector<T>(`[data-testid="${testId}"]`);

  readonly allById = (testId: string): HTMLElement[] => [
    ...this.el().querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
  ];

  readonly text = (testId: string): string =>
    this.byId(testId)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

  readonly rows = (): HTMLTableRowElement[] => [
    ...this.el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-row"]'),
  ];

  readonly latestRows = (): HTMLTableRowElement[] => [
    ...this.el().querySelectorAll<HTMLTableRowElement>('[data-testid="can-latest-row"]'),
  ];

  readonly settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();
    TestBed.tick();
  };

  readonly advance = async (ms = BATCH_MS): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms);
    await this.settle();
  };

  readonly makeCanSession = (runId: string, ringLogBacked = false) => {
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
  };

  readonly sendHelloSession = (
    session: Record<string, unknown> | null,
    syncRunId: string | null = (session?.['id'] as string | undefined) ?? null,
  ): void => {
    const ok = { ok: true, reason: null, message: null, caution: null };
    this.fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 6,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
    });
    this.fake.last().send({ type: 'synced', stream_seq: 2, run_id: syncRunId, last_seq: 1 });
  };

  readonly sendCodecRunHello = (runId = 'run-1', ringLogBacked = false): void => {
    this.sendHelloSession(this.makeCanSession(runId, ringLogBacked), runId);
  };

  readonly sendSession = (session: Record<string, unknown> | null, streamSeq = 3): void => {
    const ok = { ok: true, reason: null, message: null, caution: null };
    this.fake.last().send({
      type: 'session',
      stream_seq: streamSeq,
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      session,
    });
  };

  readonly sendCodecRunFrames = (
    frames: [number, number | null, number, number, number, number, string][],
    runId = 'run-1',
  ): void => {
    this.fake.last().send({
      type: 'can_frames',
      run_id: runId,
      networks: ['CAN1', 'CAN2'],
      frames,
      latest_seq: frames.at(-1)?.[0] ?? 0,
      client_dropped: 0,
      has_more: false,
      dropped: { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} },
    });
  };

  readonly codecListPayload = (
    items: CodecListItemFixture[],
    available = true,
    reason: string | null = null,
    syncWarnings: { network: string; file: string; code: string; message: string }[] = [],
  ) => {
    const networks: Record<string, CodecListItemFixture[]> = {};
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
  };
}

export type CanRetentionFixture = Record<string, unknown>;

/**
 * Server `/can/summary` retention fixture. Defaults to a closed, clean 10-frame recording from
 * 1 ms to 100 ms; derived fields (`closed`, `retained_frames`, `latest_seq`, `*_at_ns`) follow the
 * primary ones unless overridden.
 */
export function canRetention(o: CanRetentionFixture = {}): CanRetentionFixture {
  const num = (key: string, fallback: number): number => (o[key] as number | undefined) ?? fallback;
  const recording = (o['recording'] as boolean | undefined) ?? false;
  const total = num('total_frames', 10);
  const dropped = num('dropped_frames', 0);
  return {
    available: true,
    recording,
    closed: !recording,
    clean_close: true,
    max_bytes: 67_108_864,
    retained_bytes: 4096,
    chunk_count: 1,
    total_frames: total,
    retained_frames: total - dropped,
    dropped_frames: dropped,
    untimed_dropped: 0,
    oldest_seq: dropped + 1,
    latest_seq: total,
    oldest_ms: 1,
    latest_ms: 100,
    oldest_at_ns: num('oldest_ms', 1) * 1e6,
    latest_at_ns: num('latest_ms', 100) * 1e6,
    ...o,
  };
}

/** `/can/summary` response body. */
export const canSummaryResponse = (retention: unknown, networks: unknown[] = []) => ({
  format: 1,
  retention,
  networks,
});

/** `/can/buckets` response body for an empty, complete overview spanning `fromMs`..`toMs`. */
export const canBucketsPage = (
  retention: unknown,
  fromMs: number,
  toMs: number,
  o: Record<string, unknown> = {},
) => ({
  retention,
  from_ns: fromMs * 1e6,
  to_ns: toMs * 1e6,
  from_ms: fromMs,
  to_ms: toMs,
  buckets: [],
  approximate: false,
  complete: true,
  cursor_seq: null,
  ...o,
});

/** `/can/frames` response body: an empty single-chunk page on CAN1 unless overridden. */
export const canFramesPage = (retention: unknown, o: Record<string, unknown> = {}) => ({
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
  ...o,
});

/** `/can/summary` network entry fixture. */
export const canNetSummary = (
  name: string,
  totalFrames: number,
  extra: Record<string, unknown> = {},
) => ({
  name,
  total_frames: totalFrames,
  dropped_frames: 0,
  untimed_dropped: 0,
  dropped_from_ns: null,
  dropped_before_ns: null,
  dropped_from_ms: null,
  dropped_before_ms: null,
  ...extra,
});

/** Minimal v2 timeline JSON fixture for CAN replay specs. */
export const canTimelineDoc = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  vehicle_sil_timeline: 2,
  file: 'simulation.yaml',
  recorded_to_ms: 100,
  scenario: null,
  variables: [],
  steps: [],
  series: [],
  limits: { dropped: [] },
  ...extra,
});

/** Reconstructed J1939 message fixture with sensible single-frame defaults. */
export const canJ1939Message = (
  overrides: Partial<CanJ1939MessageItem> = {},
): CanJ1939MessageItem => ({
  seq: 1,
  first_seq: 1,
  last_seq: 1,
  at_ns: 10_000_000n,
  at_ms: 10,
  started_at_ns: 10_000_000n,
  started_at_ms: 10,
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
  data: '1122334455667788',
  ...overrides,
});

export function createCanPageHarness(): CanPageHarness {
  return new CanPageHarness();
}
