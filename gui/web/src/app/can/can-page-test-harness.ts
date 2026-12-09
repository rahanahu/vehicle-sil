import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Provider } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client';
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

  readonly sendCodecRunHello = (runId = 'run-1', ringLogBacked = false): void => {
    const ok = { ok: true, reason: null, message: null, caution: null };
    this.fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: this.makeCanSession(runId, ringLogBacked),
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      replay: null,
    });
    this.fake.last().send({ type: 'synced', stream_seq: 2, run_id: runId, last_seq: 1 });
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

export function createCanPageHarness(): CanPageHarness {
  return new CanPageHarness();
}
