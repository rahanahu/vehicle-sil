import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import {
  EnvironmentInjector,
  createEnvironmentInjector,
  runInInjectionContext,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { BATCH_MS, WriteError, type HttpOutcome } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets, httpExamples, webSocketExamples } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../auth/auth-interceptor';
import { EcuVariables } from './ecu-variables';
import { SOCKET_FACTORY, httpClientTransport } from './gui-client';
import { RunCommands } from './run-commands';

const DEMAND = { peer: 'Engine', name: 'engine.demand' };

// 包みの試験: 状態と値が signal に写ること、部品が壊れると watch をやめること、書き込みが HttpClient で出ること。
// まとめ方、つなぎ直し、履歴、結果の待ち方は gui/client の試験（variables.spec.ts）。
describe('EcuVariables', () => {
  let fake: FakeWebSockets;
  let http: HttpTestingController;
  let server: Map<string, unknown[]>;

  beforeAll(async () => {
    server = new Map((await webSocketExamples()).map((e) => [e.name, e.server]));
  });

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    vi.useRealTimers();
    sessionStorage.clear();
  });

  const sent = () => fake.sockets[0].sent.filter((m) => (m as { type: string }).type !== 'auth');

  it('shows the schema and the values as signals, and stops watching with the component', async () => {
    const variables = TestBed.inject(EcuVariables);
    expect(variables.status()).toBe('unknown');
    // 部品の代わり。destroy() で、部品が壊れたときと同じく watch が終わる
    const component = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    const watch = runInInjectionContext(component, () =>
      variables.watch([DEMAND], { periodMs: 100, history: 10 }),
    );
    fake.sockets[0].open();
    for (const message of server.get('ws-variables') ?? []) fake.sockets[0].send(message);
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(variables.status()).toBe('ended');
    expect(variables.peers().map((peer) => peer.name)).toEqual(['Engine', 'Dashboard']);
    expect(variables.find(DEMAND)).toMatchObject({ type: 'real', unit: '%', min: 0, max: 100 });
    expect(variables.find({ peer: 'Engine', name: 'nothing' })).toBeUndefined();
    expect(watch.value(DEMAND)).toEqual({
      value: 40,
      sampleMs: 200,
      simMs: 200,
      paused: true,
      simNs: 200_000_000n,
      timeEpoch: 1,
      holding: null,
      sampleNs: 200_000_000n,
      sampleSeq: 1n,
    });
    expect(watch.values()['Engine']?.['engine.demand']?.value).toBe(40);
    expect(watch.history(DEMAND)).toEqual([{ sampleMs: 200, value: 40 }]);
    expect(variables.operations().map((o) => [o.seq, o.state])).toEqual([[1, 'applied']]);
    expect(sent()).toEqual([{ type: 'watch', id: 1, variables: [DEMAND], period_ms: 100 }]);
    component.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()[1]).toEqual({ type: 'unwatch', id: 1 });
  });

  it('writes through HttpClient with the token, and passes on why a write was refused', async () => {
    const variables = TestBed.inject(EcuVariables);
    const refused = (await httpExamples()).find((e) => e.name === 'error-not-writable');
    // 書き込みは、いまの実行（ここでは 1）に向ける
    fake.sockets[0].open();
    for (const message of server.get('ws-variables') ?? []) fake.sockets[0].send(message);
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    const write = variables.write({ Engine: { 'engine.speed': 900 } }).catch((e: unknown) => e);
    const request = http.expectOne('api/write');
    expect(request.request.headers.get('Authorization')).toBe('Bearer secret');
    expect(request.request.body).toEqual({
      run_id: '1',
      instance: '0123456789abcdef',
      writes: { Engine: { 'engine.speed': 900 } },
      targets: { Engine: { incarnation: 'inc-Engine', connection_id: 1 } },
    });
    request.flush(refused?.response ?? null, { status: 400, statusText: 'Bad Request' });
    const error = await write;
    expect(error).toBeInstanceOf(WriteError);
    expect(error).toMatchObject({ kind: 'refused', code: 'not-writable' });
    for (const req of http.match('api/configs')) {
      req.flush({ root: '/root', files: [], truncated: false });
    }
    http.verify();
  });

  it('handles pre-aborted and mid-flight AbortSignal in httpClientTransport without TDZ errors', () => {
    const transport = httpClientTransport(TestBed.inject(HttpClient));

    const preAborted = new AbortController();
    preAborted.abort();
    const outcomes: HttpOutcome[] = [];
    expect(() =>
      transport(
        { method: 'POST', path: 'api/write', body: {}, signal: preAborted.signal },
        (outcome) => outcomes.push(outcome),
      ),
    ).not.toThrow();
    http.expectNone('api/write');
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: { status: 0, message: 'HTTP 0 aborted' },
    });

    const midFlight = new AbortController();
    transport(
      { method: 'POST', path: 'api/write', body: { run_id: '1' }, signal: midFlight.signal },
      (outcome) => outcomes.push(outcome),
    );
    const pending = http.expectOne('api/write');
    expect(pending.cancelled).toBe(false);
    midFlight.abort();
    expect(pending.cancelled).toBe(true);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[1]).toMatchObject({
      ok: false,
      error: { status: 0, message: 'HTTP 0 aborted' },
    });
    http.verify();
  });

  it('prefers newly checked config metadata over stale ended-run variables when switching configs', async () => {
    const variables = TestBed.inject(EcuVariables);
    const runCommands = TestBed.inject(RunCommands);

    fake.sockets[0].open();
    for (const message of server.get('ws-variables') ?? []) fake.sockets[0].send(message);
    await vi.advanceTimersByTimeAsync(BATCH_MS);

    expect(variables.status()).toBe('ended');
    expect(variables.isShowingOtherConfig()).toBe(false);
    expect(variables.catalogPeers().map((p) => p.name)).toEqual(['Engine', 'Dashboard']);

    for (const req of http.match('api/configs')) {
      req.flush({
        root: '/root',
        files: [
          { path: 'forever.yaml', simulation: true, modified: '', size: 10 },
          { path: 'other.yaml', simulation: true, modified: '', size: 10 },
        ],
        truncated: false,
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
      if (!req.cancelled) {
        req.flush({
          file: 'other.yaml',
          directory: 'scenarios',
          found: true,
          scenarios: [],
          truncated: false,
        });
      }
    }
    runCommands.draft.setFile('forever.yaml');
    expect(() => variables.stageParameter(DEMAND, 10)).toThrowError(
      expect.objectContaining({ code: 'not-parameter' }),
    );
    runCommands.draft.setFile('other.yaml');
    // The old file's input cannot veto staging while the new catalog is unknown.
    variables.stageParameter(DEMAND, 10);
    expect(runCommands.stagedParameters().get('Engine.engine.demand')).toBe(10);
    variables.clearStagedParameters();
    expect(variables.stagedValue(DEMAND)).toBeUndefined();
    http.expectNone('api/write');
    await vi.advanceTimersByTimeAsync(0);
    for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
      if (!req.cancelled) {
        req.flush({
          file: 'other.yaml',
          directory: 'scenarios',
          found: true,
          scenarios: [],
          truncated: false,
        });
      }
    }
    const checked = runCommands.draft.check();
    http.expectOne('api/check').flush({
      check: {
        vehicle_sil_check: 2,
        result: 'passed',
        file: 'other.yaml',
        errors: 0,
        warnings: 0,
        notes: 0,
        findings: [],
        networks: [],
        variants: [],
        variant: null,
        scenario: null,
        participants: [
          {
            name: 'Brake',
            line: 1,
            required: true,
            enabled: true,
            manual: false,
            step_ms: 10,
            status: 'described',
            control: null,
            variables: [
              {
                name: 'brake.gain',
                type: 'real',
                causality: 'parameter',
                unit: '',
                min: 0,
                max: 5,
                step: 0.1,
                description: 'Brake gain',
                items: null,
                builtin: false,
              },
            ],
          },
        ],
      },
    });
    await checked;

    expect(variables.isShowingOtherConfig()).toBe(true);
    expect(variables.activeConfigFile()).toBe('other.yaml');
    expect(variables.catalogPeers().map((p) => p.name)).toEqual(['Brake']);
    expect(variables.find({ peer: 'Brake', name: 'brake.gain' })).toMatchObject({
      role: 'parameter',
      writable: true,
      max: 5,
    });
    expect(variables.find(DEMAND)).toBeUndefined();
  });

  it('makes no watch when it is called outside an injection context', async () => {
    const variables = TestBed.inject(EcuVariables);
    fake.sockets[0].open();
    expect(() => variables.watch([DEMAND])).toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual([]); // 作っていないので、購読も送らない
  });
});
