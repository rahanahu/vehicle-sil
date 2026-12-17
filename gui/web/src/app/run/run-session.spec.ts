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

// 包みの試験: HttpClient（トークンつき）で送ること、LaunchDraft / SpeedPreference / rerun の連携。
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

  async function confirmDraft(file = 'a.yaml'): Promise<void> {
    await syncConnection();
    for (const req of http.match('api/configs')) {
      req.flush({
        root: '/root',
        files: [{ path: file, simulation: true, modified: '', size: 10 }],
        truncated: false,
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
      req.flush({
        file,
        directory: 'scenarios',
        found: true,
        scenarios: [{ name: 'a', path: 'scenarios/a.yaml', title: null }],
        truncated: false,
      });
    }
    await vi.advanceTimersByTimeAsync(0);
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

  it('starts from LaunchDraft, and shows the new session from the answer at once', async () => {
    await confirmDraft('a.yaml');
    run.draft.update({ disable: ['B'], start_paused: false });
    await run.speedPref.set('max');
    const started = run.startDraft({ requirePassingCheck: false });
    expect(run.starting()).toBe(true);
    const request = http.expectOne('api/run');
    expect(request.request.headers.get('Authorization')).toBe('Bearer secret');
    expect(request.request.body).toEqual({
      file: 'a.yaml',
      disable: ['B'],
      speed: 'max',
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    request.flush(runResponse({ instance: '0123456789abcdef', run_id: '1' }));
    expect(run.starting()).toBe(false);
    expect(run.status().run).toBe('starting');
    expect(run.status().result).toBeNull();
    // Preferred speed is preserved across start (D7)
    expect(run.speedPref.preferred.get()).toBe('max');
    await deliverSession('1', 1);
    await started;
    expect(run.launcherRunning()).toBe(true);
  });

  it('does not show a pending stop of the previous run on the next run', async () => {
    await syncConnection();
    run.rerun({}, 'a.yaml');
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
    run.rerun({}, 'a.yaml');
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
    run.rerun({}, 'a.yaml');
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

  it('strips scenario fields in FreeRun via LaunchDraft and preserves scenario + FreeRun across start', async () => {
    await confirmDraft('a.yaml');
    run.draft.update({
      disable: ['B'],
      variant: 'small',
      scenario: 'scenarios/a.yaml',
      case: 'c1',
      params: { k: 1 },
      after_scenario: 'pause',
      record_after_fail_ms: 250,
    });
    run.draft.setFreeRun(true);
    expect(run.draftSnapshot().selection.freeRun).toBe(true);
    expect(run.draftSnapshot().scenario).toBeNull();

    const started = run.startDraft({ requirePassingCheck: false });
    const freeReq = http.expectOne('api/run');
    expect(freeReq.request.body).toEqual({
      file: 'a.yaml',
      disable: ['B'],
      variant: 'small',
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    freeReq.flush(runResponse({ instance: '0123456789abcdef', run_id: '1' }));
    await deliverSession('1', 1);
    await started;
    expect(run.draftSnapshot().selection.freeRun).toBe(true);
    expect(run.draftSnapshot().selection.scenario).toBe('scenarios/a.yaml');
  });

  it('keeps rerun separate from LaunchDraft freeRun and preserves SpeedPreference', async () => {
    await confirmDraft('a.yaml');
    await run.speedPref.set(5);
    run.draft.setFreeRun(true);

    run.rerun({ scenario: 'scenarios/a.yaml', case: 'c1', speed: 1 }, 'a.yaml');
    const rerunReq = http.expectOne('api/run');
    expect(rerunReq.request.body).toEqual({
      file: 'a.yaml',
      disable: [],
      scenario: 'scenarios/a.yaml',
      case: 'c1',
      speed: 1,
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    expect(run.speedPref.preferred.get()).toBe(5);
    expect(run.draftSnapshot().selection.freeRun).toBe(true);
    rerunReq.flush(runResponse());
  });
});
