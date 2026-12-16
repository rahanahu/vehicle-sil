import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { BATCH_MS } from '@vehicle-sil/gui-client';
import {
  FakeWebSockets,
  HttpExample,
  httpExamples,
  webSocketExamples,
} from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { SimulationTime } from '../core/session/simulation-time';
import { RunSession } from './run-session';

// 包みの試験: HttpClient（トークンつき）で送ること、応答がその場で signal に出ること。開始と停止の決まり
// （開始中の停止、断られた理由をいつまで出すか）は gui/client の試験（run.spec.ts）。
describe('RunSession', () => {
  let examples: Map<string, HttpExample>;
  let wsExamples: Map<string, unknown[]>;
  let fake: FakeWebSockets;
  let http: HttpTestingController;
  let run: RunSession;

  beforeAll(async () => {
    examples = new Map((await httpExamples()).map((example) => [example.name, example]));
    wsExamples = new Map((await webSocketExamples()).map((e) => [e.name, e.server]));
  });

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    TestBed.configureTestingModule({
      providers: [
        RunSession,
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    run = TestBed.inject(RunSession);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const runResponse = (extra: Record<string, unknown> = {}) => ({
    ...(examples.get('run')?.response as { instance: string; run_id: string }),
    ...extra,
  });

  const flushRun = (extra: Record<string, unknown> = {}) =>
    http.expectOne('api/run').flush(runResponse(extra));

  function runningSummary(id = '1'): Record<string, unknown> {
    const msg = (wsExamples.get('ws-pass') ?? [])[3] as {
      session: Record<string, unknown>;
    };
    return { ...msg.session, id };
  }

  async function syncConnection(): Promise<void> {
    if (fake.sockets.length > 0 && fake.last().greeting.length === 0) {
      fake.last().open();
      fake.last().send((wsExamples.get('ws-pass') ?? [])[0]);
      fake.last().send((wsExamples.get('ws-pass') ?? [])[1]);
      await vi.advanceTimersByTimeAsync(BATCH_MS);
    }
  }

  async function deliverSession(id = '1', streamSeq = 1): Promise<void> {
    await syncConnection();
    fake.last().send({
      type: 'session',
      stream_seq: streamSeq,
      session: runningSummary(id),
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
  }

  it('starts, and shows the new session from the answer at once', async () => {
    await syncConnection();
    run.start({ disable: ['B'], speed: 'max', start_paused: false }, 'a.yaml');
    expect(run.starting()).toBe(true);
    const request = http.expectOne('api/run');
    expect(request.request.headers.get('Authorization')).toBe('Bearer secret');
    expect(request.request.body).toEqual({
      file: 'a.yaml',
      disable: ['B'],
      speed: 'max',
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    request.flush(runResponse());
    expect(run.starting()).toBe(false);
    // 正面の口の status: ランチャーはまだ段階を言っていない
    expect(run.status().run).toBe('starting');
    expect(run.status().result).toBeNull();
    await deliverSession('1', 1);
    expect(run.launcherRunning()).toBe(true);
  });

  it('does not show a pending stop of the previous run on the next run', async () => {
    await syncConnection();
    run.start({}, 'a.yaml');
    flushRun({ instance: '0123456789abcdef' });
    await deliverSession('1', 1);
    run.stop();
    const oldStop = http.expectOne('api/stop-session');
    expect(run.stopping()).toBe('stop');
    await deliverSession('2', 2);
    expect(run.stopping()).toBeNull();
    oldStop.flush({ instance: '0123456789abcdef', run_id: '1' });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('shows why the server refused', async () => {
    await syncConnection();
    run.start({}, 'a.yaml');
    flushRun({ instance: '0123456789abcdef' });
    await deliverSession('1', 1);
    run.forceStop();
    expect(run.stopping()).toBe('force');
    http
      .expectOne('api/stop-session')
      .flush(
        { error: { code: 'shutting-down', message: 'the server is shutting down', detail: null } },
        { status: 503, statusText: 'Service Unavailable' },
      );
    expect(run.stopping()).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.failure()).toEqual({
      op: 'force_stop',
      problem: { code: 'shutting-down', message: 'the server is shutting down' },
    });
  });

  it('leaves the failure of a time command to the time card', async () => {
    await syncConnection();
    run.start({}, 'a.yaml');
    flushRun({ instance: '0123456789abcdef' });
    await deliverSession('1', 1);
    run.stop();
    http
      .expectOne('api/stop-session')
      .flush(
        { error: { code: 'shutting-down', message: 'the server is shutting down', detail: null } },
        { status: 503, statusText: 'Service Unavailable' },
      );
    await vi.advanceTimersByTimeAsync(0);
    expect(run.failure()?.op).toBe('stop');
    // 時刻の命令が最後の操作になる: 停止の失敗は消え（正面の口が次の操作で消す）、時刻の命令の失敗は帯の下に出ない
    const time = TestBed.inject(SimulationTime);
    const sent = time.setSpeed(2);
    expect(run.failure()).toBeNull();
    http
      .expectOne('api/time')
      .flush(
        { error: { code: 'not-running', message: 'no run is going', detail: null } },
        { status: 409, statusText: 'Conflict' },
      );
    await sent;
    expect(time.failure()).toMatchObject({ op: 'speed', problem: { code: 'not-running' } });
    expect(run.failure()).toBeNull();
  });

  it('strips scenario fields when freeRunOverride is enabled and preserves it across start', async () => {
    await syncConnection();
    run.toggleFreeRunOverride();
    expect(run.freeRunOverride()).toBe(true);
    run.start(
      {
        disable: ['B'],
        variant: 'small',
        scenario: 'scenarios/a.yaml',
        case: 'c1',
        params: { k: 1 },
        after_scenario: 'pause',
        record_after_fail_ms: 250,
      },
      'a.yaml',
    );
    const freeReq = http.expectOne('api/run');
    expect(freeReq.request.body).toEqual({
      file: 'a.yaml',
      disable: ['B'],
      variant: 'small',
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    expect(run.freeRunOverride()).toBe(true);
    freeReq.flush(runResponse());
  });

  it('leaves scenario fields untouched when preserveScenario is set even with freeRunOverride on', async () => {
    await syncConnection();
    run.setFreeRunOverride(true);
    run.start(
      {
        scenario: 'scenarios/a.yaml',
        case: 'c1',
      },
      'a.yaml',
      { preserveScenario: true },
    );
    const preserveReq = http.expectOne('api/run');
    expect(preserveReq.request.body).toEqual({
      file: 'a.yaml',
      disable: [],
      scenario: 'scenarios/a.yaml',
      case: 'c1',
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    preserveReq.flush(runResponse());
  });

  it('overrides an existing intent.speed with draftSpeed on start and clears draftSpeed', async () => {
    await syncConnection();
    run.setDraftSpeed('max');
    run.start({ variant: 'small', speed: 1 }, 'a.yaml');
    const req = http.expectOne('api/run');
    expect(req.request.body).toEqual({
      file: 'a.yaml',
      disable: [],
      variant: 'small',
      speed: 'max',
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    expect(run.draftSpeed()).toBeUndefined();
    req.flush(runResponse());
  });

  it('preserves intent.speed and leaves draftSpeed intact when preserveIntentSpeed is set', async () => {
    await syncConnection();
    run.setDraftSpeed(5);
    run.setFreeRunOverride(true);
    run.start(
      {
        scenario: 'scenarios/a.yaml',
        speed: 1,
      },
      'a.yaml',
      { preserveScenario: true, preserveIntentSpeed: true },
    );
    const req = http.expectOne('api/run');
    expect(req.request.body).toEqual({
      file: 'a.yaml',
      disable: [],
      scenario: 'scenarios/a.yaml',
      speed: 1,
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    expect(run.draftSpeed()).toBe(5);
    req.flush(runResponse());
  });
});
