// Shared rig of the widget specs: server messages of the GUI protocol over a fake WebSocket, and the writes answered through
// HttpTestingController. What the widgets show is tested in the specs; how the client groups and awaits is gui/client's.
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { VariableRef } from '@vehicle-sil/gui-client';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { Visibility } from '../widgets/visibility';
import { provideVisibleNow } from './visible-now';

export const variable = (name: string, fields: object = {}) => ({
  name,
  type: 'real',
  role: 'input',
  writable: true,
  builtin: false,
  availability: 'active',
  unit: '',
  min: null,
  max: null,
  step: null,
  description: '',
  enum: null,
  ...fields,
});

export const TAKES = { ok: true, reason: null, message: null, caution: null };
const ALLOWED = { start: TAKES, stop: TAKES, force: TAKES, save: { ...TAKES, caution: null } };
const RUNTIME = { mode: 'cold', state: 'idle', config: null, reason: null, message: null };

/** ランチャーの state（write: その `allowed.write`）。部品は、ランチャーが受けると言うまで書かない。 */
export const launcherState = (write: object = TAKES, rev = 5) => ({
  seq: rev,
  rev,
  phase: 'running',
  paused: false,
  holding: false,
  speed: 1,
  pacing: 'on-time',
  stop: { requests: 0, by: null },
  scenario: false,
  allowed: { write },
  outside: [],
});

export const synced = (id: string | number = '1') => ({
  type: 'synced',
  run_id: String(id),
  last_seq: null,
});

export const values = (
  sampleMs: number,
  paused: boolean,
  peerValues: Record<string, unknown>,
  session: string | number = '1',
) => ({
  type: 'values',
  watch_id: 1,
  run_id: String(session),
  sim_ms: sampleMs,
  paused,
  peers: { Engine: { sample_ms: sampleMs, values: peerValues } },
});

export const operation = (seq: number, state: string, done: boolean, peer: object = {}) => ({
  type: 'operation',
  run_id: '1',
  seq,
  state,
  done,
  peers: { Engine: { state, applied_at_ms: null, late: false, reason: null, ...peer } },
});

export const ref = (name: string): VariableRef => ({ peer: 'Engine', name });

/** The `variables` and `hello` messages of one peer `Engine` that declares `schema`. */
export function engineProtocol(schema: object[]) {
  const variables = (state = 'ready', connected = true) => ({
    state,
    reason: null,
    initial:
      state === 'connecting'
        ? { state: 'pending' }
        : state === 'failed'
          ? { state: 'failed', code: 'ended', peer: null, reason: null }
          : { state: 'ready' },
    peers: [
      {
        name: 'Engine',
        connected,
        step0_eligible: true,
        incarnation: 'inc-Engine',
        connection_id: connected ? 1 : 0,
        variables: schema,
      },
    ],
    peers_omitted: 0,
    variables_omitted: 0,
    operations: [],
    operations_from_seq: 0,
  });
  const hello = (
    state = 'ready',
    id: string | number = '1',
    write: object = TAKES,
    instance = 'x',
  ) => ({
    type: 'hello',
    vehicle_sil_gui: 7,
    features: ['sample-provenance-v1'],
    version: '0.1.0',
    instance,
    runtime: RUNTIME,
    allowed: ALLOWED,
    session: {
      id: String(id),
      state: 'running',
      launcher: {
        mode: 'cold',
        pid: 1,
        running: true,
        process_alive: true,
        exit_code: null,
        signal: null,
        silent_s: null,
      },
      stop: 'none',
      allowed: ALLOWED,
      timeline_url: null,
      intent: {},
      variables: variables(state),
      launcher_state: launcherState(write),
    },
    replay: null,
  });
  return { variables, hello };
}

const STAMPED = new Set([
  'hello',
  'runtime',
  'allowed',
  'event',
  'synced',
  'session',
  'variables',
  'operation',
  'availability',
]);

/**
 * Fake clock, fake socket and HTTP testing for a describe block of widget specs. Call it inside `describe`; the rig is
 * ready in each test. `deliver` stamps the messages that carry a `stream_seq` and lets the client's batch pass.
 */
export function useWidgetRig() {
  let fake: FakeWebSockets;
  let http: HttpTestingController;
  let streamSeq = 1;

  beforeEach(() => {
    vi.useFakeTimers();
    streamSeq = 1;
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
        // 見えているかは本物の IntersectionObserver に任せない（描画待ちで、偽のタイマーで進まない）
        provideVisibleNow(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    TestBed.inject(Visibility);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  return {
    get fake() {
      return fake;
    },
    get http() {
      return http;
    },
    /** The next `stream_seq`, for a message sent to a socket by hand. */
    nextStreamSeq: () => streamSeq++,
    /** A new socket starts its `stream_seq` again at 1. */
    resetStreamSeq: () => {
      streamSeq = 1;
    },
    async deliver(fixture: ComponentFixture<unknown>, ...messages: unknown[]) {
      for (const message of messages) {
        const type = (message as { type?: string } | null)?.type;
        const stamp =
          message &&
          typeof message === 'object' &&
          !('stream_seq' in message) &&
          STAMPED.has(type!);
        fake.last().send(stamp ? { ...(message as object), stream_seq: streamSeq++ } : message);
      }
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      fixture.detectChanges();
    },
    text: (fixture: ComponentFixture<unknown>, testId: string) =>
      (fixture.nativeElement as HTMLElement)
        .querySelector(`[data-testid="${testId}"]`)
        ?.textContent?.replace(/\s+/g, ' ')
        .trim() ?? '',
    element: <E extends Element = HTMLElement>(fixture: ComponentFixture<unknown>, css: string) =>
      (fixture.nativeElement as HTMLElement).querySelector(css) as E,
    writes: () => http.match('api/write'),
  };
}
