import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import {
  ComponentFixture,
  DeferBlockBehavior,
  DeferBlockState,
  TestBed,
} from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { BATCH_MS, VariableInfo } from '@vehicle-sil/gui-client';
import { FakeWebSockets, httpExamples } from '@vehicle-sil/gui-client/testing';
import { authInterceptor } from '../core/auth/auth-interceptor';
import { SOCKET_FACTORY } from '../core/session/gui-client';
import { RunCommands } from '../core/session/run-commands';
import { provideVisibleNow } from '../testing/visible-now';
import { Visibility } from '../widgets/visibility';
import { VariablesPage } from './variables-page';
import { DENSITY_STORAGE_KEY, PINS_STORAGE_KEY, VIEW_MODE_STORAGE_KEY } from './workbench-model';

describe('VariablesPage', () => {
  let fake: FakeWebSockets;
  let http: HttpTestingController;
  let fixture: ComponentFixture<VariablesPage>;
  let app: object;

  beforeAll(async () => {
    const base = (await httpExamples()).find((e) => e.name === 'app')?.response as Record<
      string,
      unknown
    >;
    app = { ...base, variables: { available: true, reason: null } };
  });

  beforeEach(async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    await TestBed.configureTestingModule({
      imports: [VariablesPage],
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
        provideVisibleNow(),
        { provide: Visibility, useValue: { observe: () => () => undefined } },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(VariablesPage);
    TestBed.tick();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  });

  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const text = (testId: string) =>
    (fixture.nativeElement as HTMLElement)
      .querySelector(`[data-testid="${testId}"]`)
      ?.textContent?.replace(/\s+/g, ' ')
      .trim() ?? '';

  const ok = { ok: true, reason: null, message: null, caution: null };
  const refusal = (reason: string, message: string) => ({
    ok: false,
    reason,
    message,
    caution: null,
  });

  function baseHello(
    launcherState: Record<string, unknown>,
    extraSession: Record<string, unknown> = {},
  ) {
    return {
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: 1,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: {
        id: '1',
        run_t0_ms: 0,
        file: 'simulation.yaml',
        speed: 'max',
        state: 'running',
        phase: 'running',
        stop: 'none',
        last_seq: 1,
        last_t_ms: 100,
        time: null,
        last_command: null,
        launcher_state: launcherState,
        allowed: {
          start: refusal('already-running', 'running'),
          stop: ok,
          force: ok,
          save: { ...ok, caution: null },
        },
        timeline_url: null,
        intent: { start_paused: false },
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
        scenario: {
          file: 'scenarios/a.yaml',
          name: 'a',
          step_count: 1,
          steps: [],
          steps_omitted: 0,
          status: null,
          over_at_ms: null,
        },
        variables: {
          state: 'ready',
          reason: null,
          peers: [
            {
              name: 'Engine',
              connected: true,
              variables: [
                {
                  name: 'engine.enabled',
                  type: 'bool',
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
                },
              ],
            },
          ],
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
        },
        ...extraSession,
      },
      allowed: {
        start: refusal('already-running', 'running'),
        stop: ok,
        force: ok,
        save: { ...ok, caution: null },
      },
      replay: null,
    };
  }

  it('shows scenario-running restriction during replay, unlocks and notifies on handover, and blocks on ended', async () => {
    http.expectOne('api/app').flush(app);
    fake.last().open();
    fake.last().send(
      baseHello({
        seq: 1,
        rev: 1,
        phase: 'running',
        paused: false,
        paused_at_ms: null,
        holding: false,
        speed: 'max',
        pacing: 'on-time',
        stop: { requests: 0, by: null },
        scenario: true,
        handed_over: false,
        scenario_over_at_ms: null,
        allowed: { write: refusal('scenario-running', 'scenario plays') },
        outside: [],
      }),
    );
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    for (const req of http.match((r) => r.url.startsWith('api/dashboard'))) {
      req.flush({
        file: 'simulation.yaml',
        path: 'simulation.dashboard.yaml',
        found: false,
        errors: [],
        dashboard: null,
      });
    }
    await advance(0);
    TestBed.tick();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();

    expect(text('variables-notice')).toContain('シナリオの実行中は書けません（見るだけです）');
    const toggle = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      'button[role="switch"]',
    )!;
    expect(toggle.getAttribute('aria-disabled')).toBe('true');

    // Handover state arrives on the same run
    fake.last().send({
      type: 'event',
      stream_seq: 3,
      run_id: '1',
      event: {
        event: 'state',
        seq: 2,
        t_ms: 500,
        rev: 2,
        phase: 'running',
        paused: true,
        paused_at_ms: 500,
        holding: false,
        speed: 'max',
        pacing: 'not-paced',
        stop: { requests: 0, by: null },
        scenario: true,
        handed_over: true,
        scenario_over_at_ms: 500,
        allowed: {
          write: ok,
          step: ok,
          resume: ok,
          speed: ok,
          pause: refusal('paused', 'paused'),
        },
        outside: [],
      },
    });
    await advance(BATCH_MS);
    TestBed.tick();

    expect(text('variables-notice')).toContain('500 ms で完了し、手動操作のため一時停止しています');
    expect(text('variables-notice')).toContain('上部のバーからステップ送りや再開ができます');
    expect(text('variables-notice')).toContain('目標速度が最速 (Max) のままです');
    expect(toggle.getAttribute('aria-disabled')).not.toBe('true');
    toggle.click();
    const write = http.expectOne('api/write');
    expect(write.request.body).toEqual({
      run_id: '1',
      instance: 'inst-1',
      writes: { Engine: { 'engine.enabled': true } },
    });
    write.flush({ run_id: '1', operation: 1 });

    // Switching speed to 1x while still paused after handover clears the Max speed note
    fake.last().send({
      type: 'event',
      stream_seq: 4,
      run_id: '1',
      event: {
        event: 'state',
        seq: 3,
        t_ms: 500,
        rev: 3,
        phase: 'running',
        paused: true,
        paused_at_ms: 500,
        holding: false,
        speed: 1,
        pacing: 'on-time',
        stop: { requests: 0, by: null },
        scenario: true,
        handed_over: true,
        scenario_over_at_ms: 500,
        allowed: {
          write: ok,
          step: ok,
          resume: ok,
          speed: ok,
          pause: refusal('paused', 'paused'),
        },
        outside: [],
      },
    });
    await advance(BATCH_MS);
    TestBed.tick();
    expect(text('variables-notice')).toContain('500 ms で完了し、手動操作のため一時停止しています');
    expect(text('variables-notice')).toContain('上部のバーからステップ送りや再開ができます');
    expect(text('variables-notice')).not.toContain('最速 (Max)');

    // Ended session never displays handover notice and blocks writes
    fake.last().send({
      type: 'variables',
      stream_seq: 5,
      run_id: '1',
      variables: {
        state: 'ended',
        reason: null,
        peers: [
          {
            name: 'Engine',
            connected: true,
            variables: [
              {
                name: 'engine.enabled',
                type: 'bool',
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
              },
            ],
          },
        ],
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });
    await advance(BATCH_MS);
    TestBed.tick();
    expect(text('variables-notice')).toContain('実行は終わりました');
    expect(text('variables-notice')).not.toContain('手動操作のため一時停止');
    expect(toggle.getAttribute('aria-disabled')).toBe('true');
  });

  it('tells the user they can step or resume from the top bar when held before the first step or paused', async () => {
    http.expectOne('api/app').flush(app);
    fake.last().open();
    fake.last().send(
      baseHello(
        {
          seq: 1,
          rev: 1,
          phase: 'running',
          paused: true,
          paused_at_ms: 0,
          holding: true,
          speed: 'max',
          pacing: 'not-paced',
          stop: { requests: 0, by: null },
          scenario: false,
          handed_over: false,
          scenario_over_at_ms: null,
          allowed: {
            write: ok,
            step: ok,
            resume: ok,
            speed: ok,
            pause: refusal('paused', 'paused'),
          },
          outside: [],
        },
        { scenario: null, intent: { start_paused: true } },
      ),
    );
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    for (const req of http.match((r) => r.url.startsWith('api/dashboard'))) {
      req.flush({
        file: 'simulation.yaml',
        path: 'simulation.dashboard.yaml',
        found: false,
        errors: [],
        dashboard: null,
      });
    }
    await advance(0);
    TestBed.tick();

    expect(text('variables-notice')).toContain('最初のステップの前で止まっています');
    expect(text('variables-notice')).toContain('上部のバーからステップ送りや再開ができます');
    expect(text('variables-notice')).not.toContain('最速 (Max)');

    // Regular pause after stepping (not holding, not handed over)
    fake.last().send({
      type: 'event',
      stream_seq: 3,
      run_id: '1',
      event: {
        event: 'state',
        seq: 2,
        t_ms: 100,
        rev: 2,
        phase: 'running',
        paused: true,
        paused_at_ms: 100,
        holding: false,
        speed: 'max',
        pacing: 'not-paced',
        stop: { requests: 0, by: null },
        scenario: false,
        handed_over: false,
        scenario_over_at_ms: null,
        allowed: {
          write: ok,
          step: ok,
          resume: ok,
          speed: ok,
          pause: refusal('paused', 'paused'),
        },
        outside: [],
      },
    });
    await advance(BATCH_MS);
    TestBed.tick();

    expect(text('variables-notice')).toContain('一時停止しています');
    expect(text('variables-notice')).toContain('上部のバーからステップ送りや再開ができます');
    expect(text('variables-notice')).not.toContain('最速 (Max)');
  });

  it('omits the handover Max-speed note when switching to 1x is disallowed', async () => {
    http.expectOne('api/app').flush(app);
    fake.last().open();
    fake.last().send(
      baseHello({
        seq: 1,
        rev: 1,
        phase: 'running',
        paused: true,
        paused_at_ms: 500,
        holding: false,
        speed: 'max',
        pacing: 'not-paced',
        stop: { requests: 0, by: null },
        scenario: true,
        handed_over: true,
        scenario_over_at_ms: 500,
        allowed: {
          write: ok,
          step: ok,
          resume: ok,
          pause: refusal('paused', 'paused'),
          speed: { ...ok, min: 2, max: 10 },
        },
        outside: [],
      }),
    );
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    for (const req of http.match((r) => r.url.startsWith('api/dashboard'))) {
      req.flush({
        file: 'simulation.yaml',
        path: 'simulation.dashboard.yaml',
        found: false,
        errors: [],
        dashboard: null,
      });
    }
    await advance(0);
    TestBed.tick();

    expect(text('variables-notice')).toContain('500 ms で完了し、手動操作のため一時停止しています');
    expect(text('variables-notice')).not.toContain('最速 (Max)');

    // Also omitted when speed changes are refused altogether
    fake.last().send({
      type: 'event',
      stream_seq: 3,
      run_id: '1',
      event: {
        event: 'state',
        seq: 2,
        t_ms: 500,
        rev: 2,
        phase: 'running',
        paused: true,
        paused_at_ms: 500,
        holding: false,
        speed: 'max',
        pacing: 'not-paced',
        stop: { requests: 0, by: null },
        scenario: true,
        handed_over: true,
        scenario_over_at_ms: 500,
        allowed: {
          write: ok,
          step: ok,
          resume: ok,
          pause: refusal('paused', 'paused'),
          speed: refusal('outside-real-time', 'speed change refused'),
        },
        outside: [],
      },
    });
    await advance(BATCH_MS);
    TestBed.tick();

    expect(text('variables-notice')).toContain('500 ms で完了し、手動操作のため一時停止しています');
    expect(text('variables-notice')).not.toContain('最速 (Max)');
  });

  it('separates multiple loaded panel modules cleanly without concatenating them', async () => {
    http.expectOne('api/app').flush(app);
    fake.last().open();
    fake.last().send(
      baseHello(
        {
          seq: 1,
          rev: 1,
          phase: 'running',
          paused: false,
          paused_at_ms: null,
          holding: false,
          speed: 1,
          pacing: 'on-time',
          stop: { requests: 0, by: null },
          scenario: false,
          handed_over: false,
          scenario_over_at_ms: null,
          allowed: { write: ok },
          outside: [],
        },
        { scenario: null },
      ),
    );
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    for (const req of http.match((r) => r.url.startsWith('api/dashboard'))) {
      req.flush({
        file: 'simulation.yaml',
        path: 'simulation.dashboard.yaml',
        found: true,
        errors: [],
        dashboard: {
          title: null,
          panels: [
            { module: 'panels/a.js', url: 'panels/key/panels/a.js' },
            { module: 'panels/b.js', url: 'panels/key/panels/b.js' },
          ],
          sections: [
            {
              title: 'Engine',
              collapsed: false,
              items: [{ auto: 'Engine' }],
            },
          ],
        },
      });
    }
    await advance(0);
    TestBed.tick();

    const modulesEl = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="dashboard-modules"]',
    );
    expect(modulesEl).not.toBeNull();
    const raw = modulesEl!.textContent ?? '';
    expect(raw).not.toContain('panels/a.jspanels/b.js');
    expect(raw).not.toContain(':panels/a.js');
    expect(text('dashboard-modules')).toBe(
      '読み込んだパネルのモジュール: panels/a.js, panels/b.js',
    );
  });

  it('allows staging role: parameter values before a run from check metadata and in ended state, with count pill and clear action', async () => {
    http.expectOne('api/app').flush(app);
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
        start: ok,
        stop: refusal('not-running', 'not running'),
        force: refusal('not-running', 'not running'),
        save: { ...ok, caution: null },
      },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: null, last_seq: 0 });
    await advance(BATCH_MS);
    TestBed.tick();

    // Publish pre-run check metadata with a role: parameter variable and a role: input variable
    const runCommands = TestBed.inject(RunCommands);
    runCommands.setLaunchDraft({
      file: 'simulation.yaml',
      intent: {},
      pageBlocked: false,
      check: {
        result: 'passed',
        file: 'simulation.yaml',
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
            name: 'Engine',
            line: 1,
            required: true,
            enabled: true,
            manual: false,
            step_ms: 10,
            status: 'described',
            control: null,
            variables: [
              {
                name: 'engine.gain',
                type: 'real',
                causality: 'parameter',
                unit: '',
                min: 0,
                max: 10,
                step: 0.5,
                description: 'Loop gain',
                items: null,
                builtin: false,
              },
              {
                name: 'engine.enabled',
                type: 'bool',
                causality: 'input',
                unit: '',
                min: null,
                max: null,
                step: null,
                description: '',
                items: null,
                builtin: false,
              },
            ],
          },
        ],
      } as never,
    });
    await advance(0);
    TestBed.tick();
    for (const req of http.match((r) => r.url.startsWith('api/dashboard'))) {
      req.flush({
        file: 'simulation.yaml',
        path: 'simulation.dashboard.yaml',
        found: false,
        errors: [],
        dashboard: null,
      });
    }
    await advance(0);
    TestBed.tick();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="variables-stage-hint"]')).not.toBeNull();

    // Non-parameter input stays disabled before start
    const inputFrame = el.querySelector<HTMLElement>('[data-variable="Engine/engine.enabled"]')!;
    expect(inputFrame.querySelector('button[role="switch"]')?.getAttribute('aria-disabled')).toBe(
      'true',
    );

    // Parameter variable is editable via slider numeric input to stage a Step-0 value
    const paramFrame = el.querySelector<HTMLElement>('[data-variable="Engine/engine.gain"]')!;
    const numInput = paramFrame.querySelector<HTMLInputElement>(
      '[data-testid="slider-number-input"]',
    )!;
    expect(numInput.disabled).toBe(false);
    numInput.value = '4.5';
    numInput.dispatchEvent(new Event('input'));
    numInput.form!.requestSubmit();
    TestBed.tick();

    expect(runCommands.stagedParameters().get('Engine.engine.gain')).toBe(4.5);
    expect(paramFrame.querySelector('[data-testid="widget-staged"]')).not.toBeNull();
    expect(text('variables-staged-count')).toContain('Step-0 予約済み: 1 件');
    expect(text('staged-param-chip')).toContain('Engine.engine.gain=4.5');

    // Clear all removes the staged parameter from Front and updates the UI
    el.querySelector<HTMLButtonElement>('[data-testid="variables-staged-clear"]')!.click();
    TestBed.tick();
    expect(runCommands.stagedParameterCount()).toBe(0);
    expect(el.querySelector('[data-testid="variables-staged-count"]')).toBeNull();
    expect(paramFrame.querySelector('[data-testid="widget-staged"]')).toBeNull();
  });

  it('switches from ended Config A variables to newly checked Config B parameters and clears data-changed on Workbench unstage', async () => {
    http.expectOne('api/app').flush(app);
    fake.last().open();
    fake.last().send(
      baseHello(
        {
          seq: 1,
          rev: 1,
          phase: 'ended',
          paused: false,
          paused_at_ms: null,
          holding: false,
          speed: 1,
          pacing: 'on-time',
          stop: { requests: 1, by: 'stop' },
          scenario: false,
          handed_over: false,
          scenario_over_at_ms: null,
          allowed: { write: refusal('ended', 'run ended') },
          outside: [],
        },
        {
          file: 'forever.yaml',
          state: 'ended',
          phase: 'ended',
          scenario: null,
          allowed: {
            start: ok,
            stop: refusal('not-running', 'not running'),
            force: refusal('not-running', 'not running'),
            save: { ...ok, caution: null },
          },
          result: {
            result: 'stopped',
            end: 'stopped',
            ok: true,
            message: 'stopped',
            findings: [],
            participants: [],
          },
          launcher: {
            mode: 'cold',
            pid: 1,
            running: false,
            process_alive: false,
            exit_code: 0,
            signal: null,
            silent_s: null,
          },
          variables: {
            state: 'ended',
            reason: null,
            variables_omitted: 0,
            peers: [
              {
                name: 'Engine',
                connected: false,
                variables: [
                  {
                    name: 'engine.mode',
                    type: 'integer',
                    role: 'parameter',
                    writable: true,
                    builtin: false,
                    unit: '',
                    min: 0,
                    max: 2,
                    step: 1,
                    description: '',
                    enum: null,
                  },
                ],
              },
            ],
          },
        },
      ),
    );
    fake.last().send({ type: 'synced', stream_seq: 2, run_id: '1', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    for (const req of http.match((r) => r.url.startsWith('api/dashboard'))) {
      req.flush({
        file: 'forever.yaml',
        path: 'forever.dashboard.yaml',
        found: false,
        errors: [],
        dashboard: null,
      });
    }
    await advance(0);
    TestBed.tick();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-variable="Engine/engine.mode"]')).not.toBeNull();
    expect(text('variables-notice')).toContain('実行は終わりました');

    // Switch to Config B (simulation.yaml) with Brake.brake.gain parameter
    const runCommands = TestBed.inject(RunCommands);
    runCommands.setLaunchDraft({
      file: 'simulation.yaml',
      intent: {},
      pageBlocked: false,
      check: {
        result: 'passed',
        file: 'simulation.yaml',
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
                max: 10,
                step: 0.5,
                description: 'Brake gain',
                items: null,
                builtin: false,
              },
            ],
          },
        ],
      } as never,
    });
    await advance(0);
    TestBed.tick();
    for (const req of http.match((r) => r.url.startsWith('api/dashboard'))) {
      req.flush({
        file: 'simulation.yaml',
        path: 'simulation.dashboard.yaml',
        found: false,
        errors: [],
        dashboard: null,
      });
    }
    await advance(0);
    TestBed.tick();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();

    // Stale ended Config A variable is replaced by Config B's parameter and stale ended notice is hidden
    expect(el.querySelector('[data-variable="Engine/engine.mode"]')).toBeNull();
    expect(el.querySelector('[data-variable="Brake/brake.gain"]')).not.toBeNull();
    expect(text('variables-notice')).toBe('');

    // Switch to Workbench mode, stage Brake.brake.gain, and unstage via dense-unstage
    el.querySelector<HTMLButtonElement>('[data-testid="view-mode-workbench"]')!.click();
    TestBed.tick();

    const row = el.querySelector<HTMLElement>(
      'app-dense-variable-row[data-variable="Brake/brake.gain"]',
    )!;
    expect(row).not.toBeNull();
    const input = row.querySelector<HTMLInputElement>('[data-testid="dense-number-input"]')!;
    input.value = '3.5';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    TestBed.tick();

    expect(row.getAttribute('data-staged')).toBe('true');
    expect(row.getAttribute('data-changed')).toBe('true');

    const unstageBtn = row.querySelector<HTMLButtonElement>('[data-testid="dense-unstage"]')!;
    expect(unstageBtn).not.toBeNull();
    unstageBtn.click();
    TestBed.tick();

    expect(runCommands.stagedParameterCount()).toBe(0);
    expect(row.getAttribute('data-staged')).toBeNull();
    expect(row.getAttribute('data-changed')).toBeNull();
  });
});

describe('VariablesPage ECU selector and High-Density Workbench', () => {
  let fake: FakeWebSockets;
  let http: HttpTestingController;
  let fixture: ComponentFixture<VariablesPage>;
  let app: object;
  let streamSeq = 1;

  const ok = { ok: true, reason: null, message: null, caution: null };
  const refusal = (reason: string, message: string) => ({
    ok: false,
    reason,
    message,
    caution: null,
  });

  const makeVar = (overrides: Partial<VariableInfo> & { name: string }): VariableInfo => ({
    type: 'real',
    role: 'output',
    writable: false,
    builtin: false,
    unit: '',
    min: null,
    max: null,
    step: null,
    description: '',
    enum: null,
    ...overrides,
  });

  let sampleCheck: Record<string, unknown>;

  beforeAll(async () => {
    const all = await httpExamples();
    const base = all.find((e) => e.name === 'app')?.response as Record<string, unknown>;
    app = { ...base, variables: { available: true, reason: null } };
    sampleCheck = (
      all.find((e) => e.name === 'check-passed')?.response as {
        check: Record<string, unknown>;
      }
    ).check;
  });

  async function mount(
    peers: { name: string; connected: boolean; variables: VariableInfo[] }[],
    options: { writable?: boolean; checkParticipants?: readonly string[] } = {},
  ) {
    vi.useFakeTimers();
    streamSeq = 1;
    sessionStorage.setItem('vehicle-sil-gui-token', 'secret');
    fake = new FakeWebSockets();
    await TestBed.configureTestingModule({
      imports: [VariablesPage],
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
        provideVisibleNow(),
        {
          provide: Visibility,
          useValue: {
            observe: (_el: Element, listener: (visible: boolean) => void) => {
              listener(true);
              return () => undefined;
            },
          },
        },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(VariablesPage);
    TestBed.tick();

    http.expectOne('api/app').flush(app);
    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: streamSeq++,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: {
        id: '1',
        run_t0_ms: 0,
        file: 'simulation.yaml',
        speed: 'max',
        state: 'running',
        phase: 'running',
        stop: 'none',
        last_seq: 1,
        last_t_ms: 100,
        time: null,
        last_command: null,
        launcher_state: {
          seq: 1,
          rev: 1,
          phase: 'running',
          paused: false,
          paused_at_ms: null,
          holding: false,
          speed: 'max',
          pacing: 'on-time',
          stop: { requests: 0, by: null },
          scenario: false,
          handed_over: false,
          scenario_over_at_ms: null,
          allowed: {
            write: options.writable === false ? refusal('scenario-running', 'blocked') : ok,
          },
          outside: [],
        },
        allowed: {
          start: refusal('already-running', 'running'),
          stop: ok,
          force: ok,
          save: { ...ok, caution: null },
        },
        timeline_url: null,
        intent: { start_paused: false },
        check: options.checkParticipants
          ? {
              ...structuredClone(sampleCheck),
              participants: options.checkParticipants.map((name) => ({
                ...structuredClone((sampleCheck['participants'] as Record<string, unknown>[])[0]),
                name,
              })),
            }
          : null,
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
        variables: {
          state: 'ready',
          reason: null,
          peers,
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
        },
      },
      allowed: {
        start: refusal('already-running', 'running'),
        stop: ok,
        force: ok,
        save: { ...ok, caution: null },
      },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: streamSeq++, run_id: '1', last_seq: 1 });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();
    for (const req of http.match((r) => r.url.startsWith('api/dashboard'))) {
      req.flush({
        file: 'simulation.yaml',
        path: 'simulation.dashboard.yaml',
        found: false,
        errors: [],
        dashboard: null,
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    TestBed.tick();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();
  }

  function sendValuesToAllWatches(
    sampleMs: number,
    peers: Record<string, Record<string, number | boolean | null>>,
  ) {
    const sent = fake.last().sent as Record<string, unknown>[];
    const watchIds = new Set<number>();
    for (const msg of sent) {
      if (msg['type'] === 'watch' && typeof msg['id'] === 'number') watchIds.add(msg['id']);
      if (msg['type'] === 'unwatch' && typeof msg['id'] === 'number') watchIds.delete(msg['id']);
    }
    const payloadPeers: Record<string, { sample_ms: number; values: Record<string, unknown> }> = {};
    for (const [peer, vals] of Object.entries(peers)) {
      payloadPeers[peer] = { sample_ms: sampleMs, values: vals };
    }
    for (const watchId of watchIds) {
      fake.last().send({
        type: 'values',
        stream_seq: streamSeq++,
        watch_id: watchId,
        run_id: '1',
        sim_ms: sampleMs,
        paused: false,
        peers: payloadPeers,
      });
    }
  }

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const q = <T extends Element>(selector: string) => el().querySelector<T>(selector);
  const qAll = <T extends Element>(selector: string) => [...el().querySelectorAll<T>(selector)];

  const samplePeers = () => [
    {
      name: 'Engine',
      connected: true,
      variables: [
        makeVar({ name: 'ecu.connected', type: 'bool', role: 'input', writable: true }),
        makeVar({ name: 'engine.enabled', type: 'bool', role: 'input', writable: true }),
        makeVar({ name: 'engine.warning', type: 'bool', role: 'output', writable: false }),
        makeVar({
          name: 'engine.demand',
          type: 'real',
          role: 'input',
          writable: true,
          min: 0,
          max: 100,
          step: 0.5,
          unit: '%',
        }),
        makeVar({
          name: 'engine.offset',
          type: 'integer',
          role: 'input',
          writable: true,
          unit: 'ms',
        }),
        makeVar({
          name: 'engine.speed',
          type: 'real',
          role: 'output',
          writable: false,
          min: 0,
          max: 6000,
          step: 1,
          unit: 'rpm',
        }),
      ],
    },
    {
      name: 'Body',
      connected: true,
      variables: [
        makeVar({ name: 'body.headlamp', type: 'bool', role: 'output', writable: false }),
        makeVar({
          name: 'body.voltage',
          type: 'real',
          role: 'output',
          writable: false,
          unit: 'V',
        }),
      ],
    },
  ];

  it('defaults to "すべて" and standard mode, and filters ECUs via per-ECU selector pills', async () => {
    await mount(samplePeers());

    const allPill = q<HTMLButtonElement>('[data-testid="ecu-pill-all"]')!;
    const ecuPills = qAll<HTMLButtonElement>('[data-testid="ecu-pill"]');
    expect(allPill.getAttribute('aria-pressed')).toBe('true');
    expect(ecuPills.map((b) => b.textContent?.trim())).toEqual(['Engine', 'Body']);
    expect(q('[data-testid="view-mode-standard"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(q('[data-testid="density-selector"]')).toBeNull();
    expect(qAll('[data-testid="dashboard-section"]').map((h) => h.textContent?.trim())).toEqual([
      'Engine',
      'Body',
    ]);

    // Select Engine only
    ecuPills[0].click();
    TestBed.tick();
    expect(ecuPills[0].getAttribute('aria-pressed')).toBe('true');
    expect(allPill.getAttribute('aria-pressed')).toBe('false');
    expect(qAll('[data-testid="dashboard-section"]').map((h) => h.textContent?.trim())).toEqual([
      'Engine',
    ]);

    // Select All again
    allPill.click();
    TestBed.tick();
    expect(qAll('[data-testid="dashboard-section"]').map((h) => h.textContent?.trim())).toEqual([
      'Engine',
      'Body',
    ]);
  });

  it('toggles between Standard and Workbench modes and persists mode and S/M/L density in localStorage', async () => {
    await mount(samplePeers());

    q<HTMLButtonElement>('[data-testid="view-mode-workbench"]')!.click();
    TestBed.tick();

    expect(localStorage.getItem(VIEW_MODE_STORAGE_KEY)).toBe('workbench');
    const wb = q<HTMLElement>('[data-testid="dense-workbench-view"]')!;
    expect(wb).not.toBeNull();
    expect(wb.getAttribute('data-density')).toBe('M');
    expect(q('[data-testid="density-M"]')?.getAttribute('aria-pressed')).toBe('true');

    // Switch density to S and L
    q<HTMLButtonElement>('[data-testid="density-S"]')!.click();
    TestBed.tick();
    expect(wb.getAttribute('data-density')).toBe('S');
    expect(localStorage.getItem(DENSITY_STORAGE_KEY)).toBe('S');

    q<HTMLButtonElement>('[data-testid="density-L"]')!.click();
    TestBed.tick();
    expect(wb.getAttribute('data-density')).toBe('L');
    expect(localStorage.getItem(DENSITY_STORAGE_KEY)).toBe('L');

    // Remount picks up persisted workbench mode and L density
    TestBed.resetTestingModule();
    await mount(samplePeers());
    expect(q('[data-testid="view-mode-workbench"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(q('[data-testid="dense-workbench-view"]')?.getAttribute('data-density')).toBe('L');
  });

  it('renders DI toggle switch, DO LED lamp, AI slider+input+unit, and AO level bar+value+unit and writes changes', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    await mount(samplePeers());

    sendValuesToAllWatches(100, {
      Engine: {
        'engine.enabled': false,
        'engine.warning': true,
        'engine.demand': 25.5,
        'engine.offset': 12,
        'engine.speed': 3000,
      },
      Body: {
        'body.headlamp': false,
        'body.voltage': 12.4,
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    // DI toggle switch
    const diRow = q<HTMLElement>('[data-variable="Engine/engine.enabled"]')!;
    expect(diRow.querySelector('[data-testid="dense-badge"]')?.textContent?.trim()).toBe('DI');
    const diSwitch = diRow.querySelector<HTMLButtonElement>('[data-testid="dense-switch"]')!;
    expect(diSwitch.getAttribute('role')).toBe('switch');
    expect(diSwitch.getAttribute('aria-checked')).toBe('false');
    expect(diRow.querySelector('[data-testid="dense-value"]')?.textContent?.trim()).toBe('OFF');
    diSwitch.click();
    TestBed.tick();
    const diWrite = http.expectOne('api/write');
    expect(diWrite.request.body).toEqual({
      run_id: '1',
      instance: 'inst-1',
      writes: { Engine: { 'engine.enabled': true } },
    });
    diWrite.flush({ run_id: '1', operation: 1 });
    TestBed.tick();
    expect(diSwitch.getAttribute('aria-checked')).toBe('true');
    expect(diRow.querySelector('[data-testid="dense-value"]')?.textContent?.trim()).toBe('ON');

    // DO LED lamp
    const doRow = q<HTMLElement>('[data-variable="Engine/engine.warning"]')!;
    expect(doRow.querySelector('[data-testid="dense-badge"]')?.textContent?.trim()).toBe('DO');
    const led = doRow.querySelector<HTMLElement>('[data-testid="dense-led"]')!;
    expect(led.getAttribute('data-on')).toBe('true');
    expect(doRow.querySelector('[data-testid="dense-value"]')?.textContent?.trim()).toBe('ON');

    const offLedRow = q<HTMLElement>('[data-variable="Body/body.headlamp"]')!;
    expect(offLedRow.querySelector('[data-testid="dense-led"]')?.getAttribute('data-on')).toBe(
      'false',
    );
    expect(offLedRow.querySelector('[data-testid="dense-value"]')?.textContent?.trim()).toBe('OFF');

    // AI ranged numeric input: mini slider + spin-button-free input + unit
    const aiRanged = q<HTMLElement>('[data-variable="Engine/engine.demand"]')!;
    expect(aiRanged.querySelector('[data-testid="dense-badge"]')?.textContent?.trim()).toBe('AI');
    expect(aiRanged.querySelector('[data-testid="dense-slider"]')).not.toBeNull();
    const aiInput = aiRanged.querySelector<HTMLInputElement>('[data-testid="dense-number-input"]')!;
    expect(aiInput.type).toBe('text');
    expect(aiInput.getAttribute('inputmode')).toBe('decimal');
    expect(aiInput.value).toBe('25.5');
    expect(aiRanged.querySelector('[data-testid="dense-unit"]')?.textContent?.trim()).toBe('%');

    // Out-of-range numeric entry shows validation error and does not send HTTP write
    aiInput.value = '999';
    aiInput.dispatchEvent(new Event('input'));
    aiInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    TestBed.tick();
    expect(aiRanged.querySelector('[data-testid="dense-error"]')?.textContent).toContain('100');
    http.expectNone('api/write');

    // Valid numeric entry sends write
    aiInput.value = '62.5';
    aiInput.dispatchEvent(new Event('input'));
    aiInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    TestBed.tick();
    const aiWrite = http.expectOne('api/write');
    expect(aiWrite.request.body).toEqual({
      run_id: '1',
      instance: 'inst-1',
      writes: { Engine: { 'engine.demand': 62.5 } },
    });
    aiWrite.flush({ run_id: '1', operation: 2 });

    // AI unbounded numeric input: no slider, has input + unit
    const aiUnbounded = q<HTMLElement>('[data-variable="Engine/engine.offset"]')!;
    expect(aiUnbounded.querySelector('[data-testid="dense-slider"]')).toBeNull();
    expect(aiUnbounded.querySelector('[data-testid="dense-number-input"]')).not.toBeNull();
    expect(aiUnbounded.querySelector('[data-testid="dense-unit"]')?.textContent?.trim()).toBe('ms');

    // AO ranged numeric output: level bar + value + unit
    const aoRanged = q<HTMLElement>('[data-variable="Engine/engine.speed"]')!;
    expect(aoRanged.querySelector('[data-testid="dense-badge"]')?.textContent?.trim()).toBe('AO');
    const levelFill = aoRanged.querySelector<HTMLElement>('.level-fill')!;
    expect(levelFill.style.inlineSize).toBe('50%');
    expect(aoRanged.querySelector('[data-testid="dense-value"]')?.textContent?.trim()).toBe('3000');
    expect(aoRanged.querySelector('[data-testid="dense-unit"]')?.textContent?.trim()).toBe('rpm');

    // AO unbounded numeric output: no level bar, has value + unit
    const aoUnbounded = q<HTMLElement>('[data-variable="Body/body.voltage"]')!;
    expect(aoUnbounded.querySelector('[data-testid="dense-level-bar"]')).toBeNull();
    expect(aoUnbounded.querySelector('[data-testid="dense-value"]')?.textContent?.trim()).toBe(
      '12.40',
    );
    expect(aoUnbounded.querySelector('[data-testid="dense-unit"]')?.textContent?.trim()).toBe('V');
  });

  it('supports All / Input / Output / Pinned / Changed filter chips alongside ECU pills and search', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    await mount(samplePeers());

    // Initial observations
    sendValuesToAllWatches(100, {
      Engine: {
        'engine.enabled': false,
        'engine.warning': false,
        'engine.demand': 10,
        'engine.offset': 0,
        'engine.speed': 1000,
      },
      Body: {
        'body.headlamp': false,
        'body.voltage': 12.0,
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    // Total non-connection variables = 7 (3 inputs, 4 outputs)
    expect(qAll('app-dense-variable-row')).toHaveLength(7);

    // Filter: Inputs
    q<HTMLButtonElement>('[data-testid="workbench-filter-input"]')!.click();
    TestBed.tick();
    expect(qAll('app-dense-variable-row')).toHaveLength(3);

    // Filter: Outputs
    q<HTMLButtonElement>('[data-testid="workbench-filter-output"]')!.click();
    TestBed.tick();
    expect(qAll('app-dense-variable-row')).toHaveLength(4);

    // Pin Body/body.voltage and switch to Pinned filter
    q<HTMLButtonElement>('[data-variable="Body/body.voltage"] [data-testid="dense-pin"]')!.click();
    TestBed.tick();
    expect(JSON.parse(localStorage.getItem(PINS_STORAGE_KEY) ?? '[]')).toEqual([
      'Body/body.voltage',
    ]);

    q<HTMLButtonElement>('[data-testid="workbench-filter-pinned"]')!.click();
    TestBed.tick();
    expect(qAll('app-dense-variable-row').map((r) => r.getAttribute('data-variable'))).toEqual([
      'Body/body.voltage',
    ]);

    // Switch back to All so all rows are mounted, then mutate Engine/engine.speed from 1000 -> 2500
    q<HTMLButtonElement>('[data-testid="workbench-filter-all"]')!.click();
    TestBed.tick();

    sendValuesToAllWatches(200, {
      Engine: {
        'engine.enabled': false,
        'engine.warning': false,
        'engine.demand': 10,
        'engine.offset': 0,
        'engine.speed': 2500,
      },
      Body: {
        'body.headlamp': false,
        'body.voltage': 12.0,
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    q<HTMLButtonElement>('[data-testid="workbench-filter-changed"]')!.click();
    TestBed.tick();
    expect(qAll('app-dense-variable-row').map((r) => r.getAttribute('data-variable'))).toEqual([
      'Engine/engine.speed',
    ]);

    // Combine with ECU pill: selecting Body yields empty state under Changed filter
    q<HTMLButtonElement>('[data-testid="ecu-pill"][data-ecu="Body"]')!.click();
    TestBed.tick();
    expect(qAll('app-dense-variable-row')).toHaveLength(0);
    expect(q('[data-testid="workbench-empty"]')).not.toBeNull();
  });

  it('renders 400 variables smoothly without inner scrollbars or ellipsis truncation', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    const make400Vars = (prefix: string, count: number): VariableInfo[] =>
      Array.from({ length: count }, (_, i) => {
        const idx = String(i + 1).padStart(3, '0');
        const kind = i % 4;
        if (kind === 0) {
          return makeVar({
            name: `${prefix}.very_long_digital_input_channel_identifier_${idx}`,
            type: 'bool',
            role: 'input',
            writable: true,
          });
        }
        if (kind === 1) {
          return makeVar({
            name: `${prefix}.digital_output_lamp_status_${idx}`,
            type: 'bool',
            role: 'output',
            writable: false,
          });
        }
        if (kind === 2) {
          return makeVar({
            name: `${prefix}.analog_input_setpoint_${idx}`,
            type: 'real',
            role: 'input',
            writable: true,
            min: 0,
            max: 100,
            unit: '%',
          });
        }
        return makeVar({
          name: `${prefix}.analog_output_sensor_${idx}`,
          type: 'real',
          role: 'output',
          writable: false,
          min: 0,
          max: 5000,
          unit: 'mV',
        });
      });

    const started = performance.now();
    await mount([
      { name: 'Powertrain', connected: true, variables: make400Vars('pt', 200) },
      { name: 'Chassis', connected: true, variables: make400Vars('ch', 200) },
    ]);
    const elapsedMs = performance.now() - started;

    const rows = qAll<HTMLElement>('app-dense-variable-row');
    expect(rows).toHaveLength(400);
    expect(elapsedMs).toBeLessThan(10_000);

    // No inner scrollbar on workbench view or grids
    const wb = q<HTMLElement>('[data-testid="dense-workbench-view"]')!;
    const wbStyle = getComputedStyle(wb);
    expect(wbStyle.overflowY).not.toBe('auto');
    expect(wbStyle.overflowY).not.toBe('scroll');
    for (const grid of qAll<HTMLElement>('[data-testid="workbench-grid"]')) {
      const style = getComputedStyle(grid);
      expect(style.overflowY).not.toBe('auto');
      expect(style.overflowY).not.toBe('scroll');
    }

    // Signal name wraps naturally without ellipsis truncation
    const firstName = rows[0].querySelector<HTMLElement>('[data-testid="dense-name"]')!;
    const nameStyle = getComputedStyle(firstName);
    expect(nameStyle.overflowWrap).toBe('anywhere');
    expect(nameStyle.textOverflow).not.toBe('ellipsis');

    // ECU pill isolates 200 variables cleanly
    q<HTMLButtonElement>('[data-testid="ecu-pill"][data-ecu="Chassis"]')!.click();
    TestBed.tick();
    expect(qAll('app-dense-variable-row')).toHaveLength(200);
  });

  it('inserts <wbr> break opportunities after dots and underscores in long signal names', async () => {
    await mount([
      {
        name: 'node0',
        connected: true,
        variables: [
          makeVar({
            name: 'j1939.J1939_CAN.transport_aborts_received',
            type: 'int',
            role: 'output',
            writable: false,
          }),
          makeVar({
            name: 'node0.address_state',
            type: 'string',
            role: 'output',
            writable: false,
          }),
        ],
      },
    ]);
    q<HTMLButtonElement>('[data-testid="view-mode-workbench"]')!.click();
    TestBed.tick();

    const nameEls = qAll<HTMLElement>('[data-testid="dense-name"]');
    expect(nameEls).toHaveLength(2);
    expect(nameEls[0].textContent).toBe('j1939.J1939_CAN.transport_aborts_received');
    expect(nameEls[0].querySelectorAll('wbr').length).toBe(5);
    expect(nameEls[1].textContent).toBe('node0.address_state');
    expect(nameEls[1].querySelectorAll('wbr').length).toBe(2);
    expect(getComputedStyle(nameEls[0]).overflowWrap).toBe('anywhere');
  });

  it('clears changed-from-initial state on server restart with same run_id but preserves it across same-instance reconnect (B1)', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    const peers = samplePeers();
    await mount(peers);

    sendValuesToAllWatches(100, {
      Engine: {
        'engine.enabled': false,
        'engine.warning': false,
        'engine.demand': 10,
        'engine.offset': 0,
        'engine.speed': 1000,
      },
      Body: { 'body.headlamp': false, 'body.voltage': 12.0 },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    // Mutate engine.speed from 1000 -> 2500
    sendValuesToAllWatches(200, {
      Engine: { 'engine.speed': 2500 },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();
    expect(q('[data-variable="Engine/engine.speed"]')?.getAttribute('data-changed')).toBe('true');

    // Same-instance WebSocket reconnect with run_id '1': changed state must survive
    fake.last().close(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    fake.last().open();
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-1',
      stream_seq: streamSeq++,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: {
        id: '1',
        run_t0_ms: 0,
        file: 'simulation.yaml',
        speed: 'max',
        state: 'running',
        phase: 'running',
        stop: 'none',
        last_seq: 1,
        last_t_ms: 200,
        time: null,
        last_command: null,
        launcher_state: {
          seq: 1,
          rev: 1,
          phase: 'running',
          paused: false,
          paused_at_ms: null,
          holding: false,
          speed: 'max',
          pacing: 'on-time',
          stop: { requests: 0, by: null },
          scenario: false,
          handed_over: false,
          scenario_over_at_ms: null,
          allowed: { write: ok },
          outside: [],
        },
        allowed: {
          start: refusal('already-running', 'running'),
          stop: ok,
          force: ok,
          save: { ...ok, caution: null },
        },
        timeline_url: null,
        intent: { start_paused: false },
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
        variables: {
          state: 'ready',
          reason: null,
          peers,
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
        },
      },
      allowed: {
        start: refusal('already-running', 'running'),
        stop: ok,
        force: ok,
        save: { ...ok, caution: null },
      },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: streamSeq++, run_id: '1', last_seq: 1 });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();
    expect(q('[data-variable="Engine/engine.speed"]')?.getAttribute('data-changed')).toBe('true');

    // New server instance ('inst-2') restarting with the same run_id '1': must reset baseline & changed state
    fake.last().close(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    fake.last().open();
    streamSeq = 1;
    fake.last().send({
      type: 'hello',
      vehicle_sil_gui: 5,
      version: '0.1.0',
      instance: 'inst-2',
      stream_seq: streamSeq++,
      runtime: { mode: 'cold', state: 'idle', config: null, reason: null, message: null },
      session: {
        id: '1',
        run_t0_ms: 0,
        file: 'simulation.yaml',
        speed: 'max',
        state: 'running',
        phase: 'running',
        stop: 'none',
        last_seq: 1,
        last_t_ms: 100,
        time: null,
        last_command: null,
        launcher_state: {
          seq: 1,
          rev: 1,
          phase: 'running',
          paused: false,
          paused_at_ms: null,
          holding: false,
          speed: 'max',
          pacing: 'on-time',
          stop: { requests: 0, by: null },
          scenario: false,
          handed_over: false,
          scenario_over_at_ms: null,
          allowed: { write: ok },
          outside: [],
        },
        allowed: {
          start: refusal('already-running', 'running'),
          stop: ok,
          force: ok,
          save: { ...ok, caution: null },
        },
        timeline_url: null,
        intent: { start_paused: false },
        check: null,
        participants: [],
        findings: [],
        result: null,
        launcher: {
          mode: 'cold',
          pid: 2,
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
        variables: {
          state: 'ready',
          reason: null,
          peers,
          peers_omitted: 0,
          variables_omitted: 0,
          operations: [],
          operations_from_seq: 0,
        },
      },
      allowed: {
        start: refusal('already-running', 'running'),
        stop: ok,
        force: ok,
        save: { ...ok, caution: null },
      },
      replay: null,
    });
    fake.last().send({ type: 'synced', stream_seq: streamSeq++, run_id: '1', last_seq: 1 });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();
    expect(q('[data-variable="Engine/engine.speed"]')?.getAttribute('data-changed')).toBeNull();

    // First reading on inst-2 becomes the fresh baseline (not flagged changed)
    sendValuesToAllWatches(100, {
      Engine: { 'engine.speed': 2500 },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();
    expect(q('[data-variable="Engine/engine.speed"]')?.getAttribute('data-changed')).toBeNull();
  });

  it('keeps pre-baseline written variables marked changed when first reading arrives with written value (B2)', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    await mount(samplePeers());

    // No initial reading has arrived yet; user writes engine.enabled = true
    const diRow = q<HTMLElement>('[data-variable="Engine/engine.enabled"]')!;
    const diSwitch = diRow.querySelector<HTMLButtonElement>('[data-testid="dense-switch"]')!;
    diSwitch.click();
    TestBed.tick();
    const writeReq = http.expectOne('api/write');
    writeReq.flush({ run_id: '1', operation: 1 });
    TestBed.tick();
    expect(diRow.getAttribute('data-changed')).toBe('true');

    // Operation settles as applied, and first watch reading arrives with the written value `true`
    fake.last().send({
      type: 'operation',
      stream_seq: streamSeq++,
      run_id: '1',
      operation: {
        seq: 1,
        kind: 'write',
        status: 'applied',
        applied_at_ms: 0,
        message: null,
        peers: [{ name: 'Engine', status: 'applied', code: null, message: null }],
      },
    });
    sendValuesToAllWatches(0, {
      Engine: { 'engine.enabled': true, 'engine.speed': 0 },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    // Must remain marked changed rather than storing the written value as baseline
    expect(diRow.getAttribute('data-changed')).toBe('true');
    expect(q('[data-variable="Engine/engine.speed"]')?.getAttribute('data-changed')).toBeNull();
  });

  it('resets stale numeric draft when blocked or run ends, ignores IME Enter, and clears local error on Escape (B3, B4, B5)', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    await mount(samplePeers());

    sendValuesToAllWatches(100, {
      Engine: { 'engine.demand': 25.5 },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    const aiRow = q<HTMLElement>('[data-variable="Engine/engine.demand"]')!;
    const aiInput = aiRow.querySelector<HTMLInputElement>('[data-testid="dense-number-input"]')!;
    expect(aiInput.value).toBe('25.5');

    // B4: IME composing Enter must NOT submit a write
    aiInput.value = '50';
    aiInput.dispatchEvent(new Event('input'));
    const composingEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      cancelable: true,
    });
    aiInput.dispatchEvent(composingEnter);
    TestBed.tick();
    expect(composingEnter.defaultPrevented).toBe(false);
    http.expectNone('api/write');

    // B5: Out-of-range entry sets local error; Escape reverts draft AND clears error + data-error
    aiInput.value = '999';
    aiInput.dispatchEvent(new Event('input'));
    aiInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    TestBed.tick();
    expect(aiRow.getAttribute('data-error')).toBe('true');
    expect(aiRow.querySelector('[data-testid="dense-error"]')?.textContent).toContain('100');
    http.expectNone('api/write');

    aiInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    TestBed.tick();
    expect(aiInput.value).toBe('25.5');
    expect(aiRow.getAttribute('data-error')).toBeNull();
    expect(aiRow.querySelector('[data-testid="dense-error"]')).toBeNull();

    // B3 + B5: Uncommitted draft and validation error both clear when row becomes blocked
    aiInput.value = '999';
    aiInput.dispatchEvent(new Event('input'));
    aiInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    TestBed.tick();
    expect(aiRow.getAttribute('data-error')).toBe('true');
    expect(aiInput.value).toBe('999');

    fake.last().send({
      type: 'event',
      stream_seq: streamSeq++,
      run_id: '1',
      event: {
        event: 'state',
        seq: 2,
        t_ms: 200,
        rev: 2,
        phase: 'running',
        paused: false,
        paused_at_ms: null,
        holding: false,
        speed: 'max',
        pacing: 'not-paced',
        stop: { requests: 0, by: null },
        scenario: true,
        handed_over: false,
        scenario_over_at_ms: null,
        allowed: { write: refusal('scenario-running', 'scenario plays') },
        outside: [],
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    expect(aiInput.disabled).toBe(true);
    expect(aiInput.value).toBe('25.5');
    expect(aiRow.getAttribute('data-error')).toBeNull();
    expect(aiRow.querySelector('[data-testid="dense-error"]')).toBeNull();
  });

  it('keeps connection-only participant ECUs visible in Workbench mode with their bus toggle (B6)', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    await mount([
      {
        name: 'Gateway',
        connected: true,
        variables: [
          makeVar({ name: 'ecu.connected', type: 'bool', role: 'input', writable: true }),
        ],
      },
      {
        name: 'Body',
        connected: true,
        variables: [
          makeVar({ name: 'body.headlamp', type: 'bool', role: 'output', writable: false }),
        ],
      },
    ]);

    expect(
      qAll('[data-testid="workbench-ecu-section"]').map((s) => s.getAttribute('data-ecu')),
    ).toEqual(['Gateway', 'Body']);
    expect(
      q('[data-testid="bus-connection"][data-variable="Gateway/ecu.connected"]'),
    ).not.toBeNull();

    // Selecting Input keeps Gateway visible with its bus toggle
    q<HTMLButtonElement>('[data-testid="workbench-filter-input"]')!.click();
    TestBed.tick();
    expect(
      qAll('[data-testid="workbench-ecu-section"]').map((s) => s.getAttribute('data-ecu')),
    ).toEqual(['Gateway']);

    // Selecting Output hides Gateway and shows Body
    q<HTMLButtonElement>('[data-testid="workbench-filter-output"]')!.click();
    TestBed.tick();
    expect(
      qAll('[data-testid="workbench-ecu-section"]').map((s) => s.getAttribute('data-ecu')),
    ).toEqual(['Body']);
  });

  it('does not mark a variable changed when a pre-baseline write is refused (B8)', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    await mount([
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVar({ name: 'engine.demand', type: 'real', role: 'input', writable: true }),
        ],
      },
    ]);

    const demandRow = q('[data-variable="Engine/engine.demand"]')!;
    const input = demandRow.querySelector<HTMLInputElement>('[data-testid="dense-number-input"]')!;
    input.value = '50';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    TestBed.tick();

    const writeReq = http.expectOne('api/write');
    writeReq.flush(
      { error: { code: 'not-writable', message: 'refused' } },
      { status: 409, statusText: 'Conflict' },
    );
    await vi.advanceTimersByTimeAsync(0);
    TestBed.tick();

    sendValuesToAllWatches(0, { Engine: { 'engine.demand': 0 } });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    expect(demandRow.getAttribute('data-changed')).toBeNull();
    expect(q('[data-testid="workbench-filter-changed"]')!.textContent).toContain('0');
  });

  it('propagates DenseVariableRow validation errors through shared VariableBinder, rejects unsafe integers, and avoids zombie errors after block', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'workbench');
    await mount(samplePeers());

    sendValuesToAllWatches(100, {
      Engine: { 'engine.demand': 25.5, 'engine.offset': 10 },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    // Unsafe integer on integer variable is rejected locally and propagates via VariableBinder
    const offsetRow = q<HTMLElement>('[data-variable="Engine/engine.offset"]')!;
    const offsetInput = offsetRow.querySelector<HTMLInputElement>(
      '[data-testid="dense-number-input"]',
    )!;
    offsetInput.value = '1e20';
    offsetInput.dispatchEvent(new Event('input'));
    offsetInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    TestBed.tick();
    expect(offsetRow.getAttribute('data-error')).toBe('true');
    expect(offsetRow.querySelector('[data-testid="dense-error"]')?.textContent).toContain(
      '整数を入れてください',
    );
    http.expectNone('api/write');

    // Switching to Standard view exposes the exact same shared VariableBinder invalid status
    q<HTMLButtonElement>('[data-testid="view-mode-standard"]')!.click();
    TestBed.tick();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();
    const stdOffsetFrame = q<HTMLElement>('[data-variable="Engine/engine.offset"]')!;
    expect(stdOffsetFrame.getAttribute('data-write')).toBe('invalid');
    expect(stdOffsetFrame.querySelector('[data-testid="widget-error"]')?.textContent).toContain(
      '整数を入れてください',
    );

    // Switch back to Workbench: Escape clears the shared invalid status so neither remount nor Standard view resurrects it
    q<HTMLButtonElement>('[data-testid="view-mode-workbench"]')!.click();
    TestBed.tick();
    const offsetRow2 = q<HTMLElement>('[data-variable="Engine/engine.offset"]')!;
    const offsetInput2 = offsetRow2.querySelector<HTMLInputElement>(
      '[data-testid="dense-number-input"]',
    )!;
    expect(offsetRow2.getAttribute('data-error')).toBe('true');
    offsetInput2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    TestBed.tick();
    expect(offsetRow2.getAttribute('data-error')).toBeNull();
    expect(offsetRow2.querySelector('[data-testid="dense-error"]')).toBeNull();

    // Unmount and remount via Workbench filter toggle (Output -> All) must not resurrect dismissed error
    q<HTMLButtonElement>('[data-testid="workbench-filter-output"]')!.click();
    TestBed.tick();
    q<HTMLButtonElement>('[data-testid="workbench-filter-all"]')!.click();
    TestBed.tick();
    expect(
      q<HTMLElement>('[data-variable="Engine/engine.offset"]')!.getAttribute('data-error'),
    ).toBeNull();

    // Switching to Standard view after Escape also sees cleared shared VariableBinder status
    q<HTMLButtonElement>('[data-testid="view-mode-standard"]')!.click();
    TestBed.tick();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();
    expect(
      q<HTMLElement>('[data-variable="Engine/engine.offset"]')!.getAttribute('data-write'),
    ).toBe('idle');
    expect(
      q<HTMLElement>('[data-variable="Engine/engine.offset"]')!
        .querySelector('[data-testid="widget-error"]')
        ?.textContent?.trim(),
    ).toBe('');

    // Return to Workbench and re-submit invalid unsafe integer
    q<HTMLButtonElement>('[data-testid="view-mode-workbench"]')!.click();
    TestBed.tick();
    const offsetRow3 = q<HTMLElement>('[data-variable="Engine/engine.offset"]')!;
    const offsetInput3 = offsetRow3.querySelector<HTMLInputElement>(
      '[data-testid="dense-number-input"]',
    )!;
    offsetInput3.value = '9007199254740992';
    offsetInput3.dispatchEvent(new Event('input'));
    offsetInput3.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    TestBed.tick();
    expect(offsetRow3.getAttribute('data-error')).toBe('true');

    // Blocking clears shared invalid error uniformly via bindVariable(); unblocking + filter remount must not resurrect it
    fake.last().send({
      type: 'event',
      stream_seq: streamSeq++,
      run_id: '1',
      event: {
        event: 'state',
        seq: 2,
        t_ms: 200,
        rev: 2,
        phase: 'running',
        paused: false,
        paused_at_ms: null,
        holding: false,
        speed: 'max',
        pacing: 'not-paced',
        stop: { requests: 0, by: null },
        scenario: true,
        handed_over: false,
        scenario_over_at_ms: null,
        allowed: { write: refusal('scenario-running', 'scenario plays') },
        outside: [],
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();
    expect(offsetRow3.getAttribute('data-error')).toBeNull();

    fake.last().send({
      type: 'event',
      stream_seq: streamSeq++,
      run_id: '1',
      event: {
        event: 'state',
        seq: 3,
        t_ms: 300,
        rev: 3,
        phase: 'running',
        paused: true,
        paused_at_ms: 300,
        holding: false,
        speed: 1,
        pacing: 'on-time',
        stop: { requests: 0, by: null },
        scenario: true,
        handed_over: true,
        scenario_over_at_ms: 300,
        allowed: { write: ok },
        outside: [],
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();
    expect(offsetRow3.getAttribute('data-error')).toBeNull();

    q<HTMLButtonElement>('[data-testid="workbench-filter-output"]')!.click();
    TestBed.tick();
    q<HTMLButtonElement>('[data-testid="workbench-filter-all"]')!.click();
    TestBed.tick();
    const offsetRow4 = q<HTMLElement>('[data-variable="Engine/engine.offset"]')!;
    const offsetInput4 = offsetRow4.querySelector<HTMLInputElement>(
      '[data-testid="dense-number-input"]',
    )!;
    expect(offsetRow4.getAttribute('data-error')).toBeNull();

    // Uncommitted draft survives an unrelated same-run variables broadcast
    offsetInput4.value = '－５';
    offsetInput4.dispatchEvent(new Event('input'));
    TestBed.tick();
    fake.last().send({
      type: 'variables',
      stream_seq: streamSeq++,
      run_id: '1',
      variables: {
        state: 'ready',
        reason: null,
        peers: samplePeers().map((p) => ({
          ...p,
          connected: p.name === 'Body' ? false : p.connected,
          variables: p.variables.map((v) => ({ ...v, availability: 'active' })),
        })),
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();
    expect(offsetInput4.value).toBe('－５');

    // Full-width signed integer is normalized and written cleanly
    offsetInput4.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    TestBed.tick();
    const writeReq = http.expectOne('api/write');
    expect(writeReq.request.body).toEqual({
      run_id: '1',
      instance: 'inst-1',
      writes: { Engine: { 'engine.offset': -5 } },
    });
    writeReq.flush({ run_id: '1', operation: 3 });
  });

  it('clears stale invalid errors while unmounted via ECU pill switch or Workbench filter across schema changes and block/unblock (Z1a/Z1b/Z1c)', async () => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, 'standard');
    await mount(samplePeers());
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();

    const makeLauncherEvent = (seq: number, writeAllowed: object) => ({
      type: 'event',
      stream_seq: streamSeq++,
      run_id: '1',
      event: {
        event: 'state',
        seq,
        t_ms: seq * 100,
        rev: seq,
        phase: 'running',
        paused: false,
        paused_at_ms: null,
        holding: false,
        speed: 1,
        pacing: 'on-time',
        stop: { requests: 0, by: null },
        scenario: false,
        handed_over: false,
        scenario_over_at_ms: null,
        allowed: { write: writeAllowed },
        outside: [],
      },
    });

    // Z1a: Standard NumberWidget unmounted via ECU pill (Engine -> Body -> Engine) across mid-run max change
    const stdOffset = q<HTMLElement>('[data-variable="Engine/engine.offset"]')!;
    const stdInput = stdOffset.querySelector<HTMLInputElement>('[data-testid="widget-control"]')!;
    stdInput.value = '1e20';
    stdInput.dispatchEvent(new Event('input'));
    stdInput.form!.requestSubmit();
    TestBed.tick();
    expect(stdOffset.querySelector('[data-testid="widget-error"]')?.textContent).toContain(
      '整数を入れてください',
    );

    q<HTMLButtonElement>('[data-testid="ecu-pill"][data-ecu="Body"]')!.click();
    TestBed.tick();
    expect(q<HTMLElement>('[data-variable="Engine/engine.offset"]')).toBeNull();

    // Update Engine/engine.offset editable schema (max: null -> 500) while unmounted
    fake.last().send({
      type: 'variables',
      stream_seq: streamSeq++,
      run_id: '1',
      variables: {
        state: 'ready',
        reason: null,
        peers: samplePeers().map((p) => ({
          ...p,
          variables: p.variables.map((v) => ({
            ...v,
            availability: 'active',
            ...(p.name === 'Engine' && v.name === 'engine.offset' ? { max: 500 } : {}),
          })),
        })),
        peers_omitted: 0,
        variables_omitted: 0,
        operations: [],
        operations_from_seq: 0,
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    q<HTMLButtonElement>('[data-testid="ecu-pill"][data-ecu="Engine"]')!.click();
    TestBed.tick();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();
    const stdOffsetAfterSchema = q<HTMLElement>('[data-variable="Engine/engine.offset"]')!;
    expect(stdOffsetAfterSchema.getAttribute('data-write')).toBe('idle');
    expect(
      stdOffsetAfterSchema.querySelector('[data-testid="widget-error"]')?.textContent?.trim(),
    ).toBe('');

    // Z1b: Standard NumberWidget unmounted via ECU pill across launcher block -> unblock
    const stdInput2 = stdOffsetAfterSchema.querySelector<HTMLInputElement>(
      '[data-testid="widget-control"]',
    )!;
    stdInput2.value = '999';
    stdInput2.dispatchEvent(new Event('input'));
    stdInput2.form!.requestSubmit();
    TestBed.tick();
    expect(
      stdOffsetAfterSchema.querySelector('[data-testid="widget-error"]')?.textContent,
    ).toContain('500 以下にしてください');

    q<HTMLButtonElement>('[data-testid="ecu-pill"][data-ecu="Body"]')!.click();
    TestBed.tick();
    fake.last().send(makeLauncherEvent(2, refusal('scenario-running', 'scenario plays')));
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fake.last().send(makeLauncherEvent(3, ok));
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    q<HTMLButtonElement>('[data-testid="ecu-pill"][data-ecu="Engine"]')!.click();
    TestBed.tick();
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }
    TestBed.tick();
    expect(
      q<HTMLElement>('[data-variable="Engine/engine.offset"]')!.getAttribute('data-write'),
    ).toBe('idle');

    // Z1c: DenseVariableRow unmounted via Workbench filter (All -> Output -> All) across launcher block -> unblock
    q<HTMLButtonElement>('[data-testid="view-mode-workbench"]')!.click();
    TestBed.tick();
    const wbRow = q<HTMLElement>('[data-variable="Engine/engine.offset"]')!;
    const wbInput = wbRow.querySelector<HTMLInputElement>('[data-testid="dense-number-input"]')!;
    wbInput.value = '999';
    wbInput.dispatchEvent(new Event('input'));
    wbInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    TestBed.tick();
    expect(wbRow.getAttribute('data-error')).toBe('true');

    q<HTMLButtonElement>('[data-testid="workbench-filter-output"]')!.click();
    TestBed.tick();
    expect(q<HTMLElement>('[data-variable="Engine/engine.offset"]')).toBeNull();

    fake.last().send(makeLauncherEvent(4, refusal('scenario-running', 'scenario plays')));
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    fake.last().send(makeLauncherEvent(5, ok));
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    q<HTMLButtonElement>('[data-testid="workbench-filter-all"]')!.click();
    TestBed.tick();
    expect(
      q<HTMLElement>('[data-variable="Engine/engine.offset"]')!.getAttribute('data-error'),
    ).toBeNull();
  });

  it('orders ECU pills and sections by session.check.participants in both Standard and Workbench views with connection-order fallback', async () => {
    // Connect in scrambled order relative to simulation.yaml declaration order
    const peers = [
      {
        name: 'ExternalProbe',
        connected: true,
        variables: [makeVar({ name: 'probe.v', type: 'real', role: 'output', writable: false })],
      },
      {
        name: 'Transmission',
        connected: true,
        variables: [
          makeVar({ name: 'trans.gear', type: 'integer', role: 'output', writable: false }),
        ],
      },
      {
        name: 'Dashboard',
        connected: true,
        variables: [makeVar({ name: 'dash.rpm', type: 'real', role: 'output', writable: false })],
      },
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVar({ name: 'engine.speed', type: 'real', role: 'output', writable: false }),
        ],
      },
    ];
    await mount(peers, { checkParticipants: ['Engine', 'Transmission', 'Dashboard'] });

    const expectedOrder = ['Engine', 'Transmission', 'Dashboard', 'ExternalProbe'];
    expect(qAll('[data-testid="ecu-pill"]').map((b) => b.textContent?.trim())).toEqual(
      expectedOrder,
    );
    expect(qAll('[data-testid="dashboard-section"]').map((h) => h.textContent?.trim())).toEqual(
      expectedOrder,
    );

    q<HTMLButtonElement>('[data-testid="view-mode-workbench"]')!.click();
    TestBed.tick();
    expect(
      qAll('[data-testid="workbench-ecu-section"]').map((s) => s.getAttribute('data-ecu')),
    ).toEqual(expectedOrder);
  });

  it('shows matching total and filtered counts between Standard and Workbench including ecu.bus search', async () => {
    const busVars = (net: string): VariableInfo[] => [
      makeVar({
        name: `ecu.bus.${net}.connected`,
        type: 'bool',
        role: 'input',
        writable: true,
        builtin: true,
      }),
      makeVar({
        name: `ecu.bus.${net}.tx`,
        type: 'bool',
        role: 'input',
        writable: true,
        builtin: true,
      }),
      makeVar({
        name: `ecu.bus.${net}.rx`,
        type: 'bool',
        role: 'input',
        writable: true,
        builtin: true,
      }),
    ];
    await mount([
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVar({
            name: 'ecu.connected',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          ...busVars('PowertrainCAN'),
          makeVar({ name: 'engine.speed', type: 'real', role: 'output', writable: false }),
        ],
      },
      {
        name: 'Transmission',
        connected: true,
        variables: [
          makeVar({
            name: 'ecu.connected',
            type: 'bool',
            role: 'input',
            writable: true,
            builtin: true,
          }),
          ...busVars('PowertrainCAN'),
          ...busVars('BodyCAN'),
          makeVar({ name: 'trans.gear', type: 'integer', role: 'output', writable: false }),
        ],
      },
    ]);

    // 2 regular + 2 ecu.connected + 3 busGates = 7 in Standard
    const stdTotalText = q('[data-testid="variables-count"]')!.textContent?.trim();
    expect(stdTotalText).toBe('7 個の変数');

    const filterInput = q<HTMLInputElement>('[data-testid="variables-filter"]')!;
    filterInput.value = 'ecu.bus';
    filterInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    const stdBusSearchText = q('[data-testid="variables-count"]')!.textContent?.trim();
    expect(stdBusSearchText).toBe('7 個中 3 個');

    // Switch to Workbench: exact same filtered count and non-zero ECU badges
    q<HTMLButtonElement>('[data-testid="view-mode-workbench"]')!.click();
    TestBed.tick();
    expect(q('[data-testid="variables-count"]')!.textContent?.trim()).toBe(stdBusSearchText);
    expect(qAll('.ecu-count').map((n) => n.textContent?.trim())).toEqual(['1', '2']);
    expect(qAll('app-bus-gates')).toHaveLength(2);

    // Clear search: exact same total count as Standard
    filterInput.value = '';
    filterInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(q('[data-testid="variables-count"]')!.textContent?.trim()).toBe(stdTotalText);
  });

  it('toggles built-in monitoring variables in Workbench via the Monitoring variables chip', async () => {
    await mount([
      {
        name: 'Engine',
        connected: true,
        variables: [
          makeVar({ name: 'engine.speed', type: 'real', role: 'output', writable: false }),
          makeVar({
            name: 'peer.steps',
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
          makeVar({
            name: 'can.CAN1.frames_sent',
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
          makeVar({
            name: 'lin.LIN1.frames_sent',
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
          makeVar({
            name: 'eth.ETH0.frames_received',
            type: 'integer',
            role: 'output',
            writable: false,
            builtin: true,
          }),
        ],
      },
    ]);

    q<HTMLButtonElement>('[data-testid="view-mode-workbench"]')!.click();
    TestBed.tick();

    const toggle = q<HTMLButtonElement>('[data-testid="workbench-toggle-monitoring"]')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.textContent).toContain('4');
    expect(qAll('app-dense-variable-row').map((r) => r.getAttribute('data-variable'))).toEqual([
      'Engine/engine.speed',
    ]);
    expect(q('[data-testid="variables-count"]')!.textContent?.trim()).toBe('5 個中 1 個');

    toggle.click();
    TestBed.tick();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(qAll('app-dense-variable-row')).toHaveLength(5);
    expect(q('[data-testid="variables-count"]')!.textContent?.trim()).toBe('5 個の変数');

    toggle.click();
    TestBed.tick();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(qAll('app-dense-variable-row')).toHaveLength(1);
  });
});
