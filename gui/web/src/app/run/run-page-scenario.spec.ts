import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client';
import { pageIntent } from '@vehicle-sil/gui-client/elements';
import { FakeWebSockets, protocolExamples } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { CHECK_DELAY_MS } from './run-page';
import { RunCommands } from '../core/session/run-commands';
import { createRunPageHarness } from './run-page-test-harness';

describe('RunPage: scenarios, handover, variants, and parameters', () => {
  const harness = createRunPageHarness(() => new FakeWebSockets(), {
    useFakeTimers: () => vi.useFakeTimers(),
    useRealTimers: () => vi.useRealTimers(),
    advanceTimersByTimeAsync: (ms) => vi.advanceTimersByTimeAsync(ms),
  });
  const {
    response,
    server,
    text,
    button,
    disabled,
    advance,
    settle,
    answerScenarios,
    checkRequest,
    openWithFiles,
  } = harness;

  beforeAll(async () => {
    harness.setExamples(await protocolExamples());
  });

  beforeEach(async () => {
    await harness.setup();
  });

  afterEach(() => {
    harness.teardown();
  });

  it('controls after_scenario handover option, omits stop_at_ms on pause, and disables handover when unsupported', async () => {
    const appWithHandover = () => {
      const base = response('app') as { launcher: { version: { features: string[] } } };
      return {
        ...base,
        launcher: {
          ...base.launcher,
          version: {
            ...base.launcher.version,
            features: [...new Set([...base.launcher.version.features, 'scenario-handover'])],
          },
        },
      };
    };
    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(appWithHandover());
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    // No after-scenario selector when no scenario is chosen
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="after-scenario"]'),
    ).toBeNull();

    // Enter invalid stopAt first ('0') and select a scenario
    const stopInput = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="stop-at-ms"]',
    )!;
    stopInput.value = '0';
    stopInput.dispatchEvent(new Event('input'));
    stopInput.dispatchEvent(new Event('blur'));
    TestBed.tick();
    expect(disabled(button(fixture, 'start'))).toBe(true);

    const page = harness.runPage<{
      selectScenario(s: string | null): void;
      selectAfterScenario(v: 'stop' | 'pause'): void;
    }>(fixture);
    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    page.selectScenario(firstScenario);
    TestBed.tick();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    // Default is 'stop', which keeps stop_at_ms validation active and omits after_scenario
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="after-scenario"]'),
    ).not.toBeNull();
    expect(disabled(button(fixture, 'start'))).toBe(true);

    // Fix stopAt to '1003', verify it sends stop_at_ms when 'stop' is chosen
    stopInput.value = '1003';
    stopInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    const stopCheck = await checkRequest();
    expect(stopCheck.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: [],
      manual: [],
      scenario: firstScenario,
      speed: 1,
      stop_at_ms: 1003,
    });
    stopCheck.flush(response('check-passed'));
    await settle();

    // Switch to 'pause' (handover): stop-at-ms becomes disabled/cleared, stop_at_ms omitted everywhere
    const pauseRadio = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="after-scenario-pause"] input[type="radio"]',
    )!;
    pauseRadio.click();
    TestBed.tick();
    expect(stopInput.disabled).toBe(true);
    expect(stopInput.value).toBe('');
    expect(pageIntent.get()).toMatchObject({
      scenario: firstScenario,
      after_scenario: 'pause',
    });
    expect(pageIntent.get().stop_at_ms).toBeUndefined();
    const pauseCheck = await checkRequest();
    expect(pauseCheck.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: [],
      manual: [],
      scenario: firstScenario,
      after_scenario: 'pause',
      speed: 1,
    });
    expect((pauseCheck.request.body as Record<string, unknown>)['stop_at_ms']).toBeUndefined();
    pauseCheck.flush(response('check-passed'));
    await advance(1);
    await settle();
    expect(disabled(button(fixture, 'start'))).toBe(false);

    button(fixture, 'start').click();
    const runReq = harness.http.expectOne('api/run');
    expect(runReq.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: [],
      manual: [],
      scenario: firstScenario,
      after_scenario: 'pause',
      speed: 1,
    });
    runReq.flush(response('run'));
  });

  it('keeps time controls and shows handover badge when handed over, and hides it on non-handover outcomes', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    const ok = { ok: true, reason: null, message: null, caution: null };
    const scenarioSummary = {
      file: 'scenarios/a.yaml',
      name: 'a',
      step_count: 1,
      steps: [],
      steps_omitted: 0,
      status: null,
      over_at_ms: null,
    };
    const baseSession = (
      (server('ws-pass')[3] ?? (server('ws-pass')[2] as unknown)) as {
        session: Record<string, unknown>;
      }
    ).session;
    const runningHandoverSummary = {
      ...baseSession,
      id: '9',
      file: 'bad-lines.yaml',
      state: 'running',
      phase: 'running',
      result: null,
      launcher: {
        mode: 'cold',
        running: true,
        process_alive: true,
        exit_code: null,
        signal: null,
        silent_s: null,
      },
      scenario: scenarioSummary,
      launcher_state: {
        seq: 5,
        rev: 5,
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
          pause: { ok: false, reason: 'paused', message: 'already paused', caution: null },
          resume: ok,
          step: { ...ok, min_ms: 10, max_ms: 5000 },
          speed: { ...ok, min: 0.1, max: 100 },
          run_until: ok,
          stop: ok,
          write: ok,
        },
        outside: [],
      },
    };
    harness.fake.last().send({ type: 'session', stream_seq: 10, session: runningHandoverSummary });
    harness.fake.last().send({ type: 'synced', stream_seq: 11, run_id: '9', last_seq: 5 });
    await advance(BATCH_MS);
    TestBed.tick();
    expect(text(fixture, 'scenario-handover')).toContain('500 ms');
    expect(text(fixture, 'outcome')).toContain('一時停止中');
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="time-card"]'),
    ).not.toBeNull();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="result-card"]'),
    ).toBeNull();

    // Crashed session never shows handover badge
    harness.fake.last().send({
      type: 'session',
      stream_seq: 12,
      session: {
        ...runningHandoverSummary,
        state: 'ended',
        launcher: {
          mode: 'cold',
          running: false,
          process_alive: false,
          exit_code: 1,
          signal: null,
          silent_s: null,
        },
      },
    });
    await advance(BATCH_MS);
    TestBed.tick();
    await advance(CHECK_DELAY_MS);
    for (const request of harness.http.match('api/check')) request.flush(response('check-passed'));
    answerScenarios();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="scenario-handover"]'),
    ).toBeNull();
  });

  it('preserves carried afterScenario pause and keeps stopAt disabled/omitted across language switch when selected file differs from session file', async () => {
    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    sessionStorage.setItem(
      'vehicle-sil-gui-carry',
      JSON.stringify({
        run: {
          session: '1',
          chosen: 'forever.yaml',
          file: 'forever.yaml',
          disable: [],
          manual: [],
          speed: 1,
          stopAt: 'abc',
          stopAtEdited: true,
          stopSession: null,
          scenario: firstScenario,
          afterScenario: 'pause',
          logSource: '',
        },
      }),
    );
    const appBase = response('app') as { launcher: { version: { features: string[] } } };
    const appWithHandover = {
      ...appBase,
      launcher: {
        ...appBase.launcher,
        version: {
          ...appBase.launcher.version,
          features: [...new Set([...appBase.launcher.version.features, 'scenario-handover'])],
        },
      },
    };
    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(appWithHandover);
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    // ws-pass[3] has session id '1' and file 'simulation.yaml' (!== 'forever.yaml')
    const endedSummary = structuredClone(server('ws-pass')[3]) as {
      session: {
        state: string;
        ended_at: string;
        launcher: { running: boolean };
        allowed: { start: { ok: boolean; reason: string | null; message: string | null } };
      };
    };
    endedSummary.session.state = 'ended';
    endedSummary.session.ended_at = '2026-01-01T00:00:01Z';
    endedSummary.session.launcher.running = false;
    endedSummary.session.allowed.start = { ok: true, reason: null, message: null };
    harness.fake.last().send(endedSummary);
    harness.fake.last().send({ type: 'synced', stream_seq: 99, run_id: '1', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();

    const checkReq = await checkRequest();
    expect(checkReq.request.body).toEqual({
      file: 'forever.yaml',
      disable: [],
      manual: [],
      scenario: firstScenario,
      after_scenario: 'pause',
      speed: 1,
    });
    expect((checkReq.request.body as Record<string, unknown>)['stop_at_ms']).toBeUndefined();
    checkReq.flush(response('check-passed'));
    await advance(1);
    await settle();

    const pauseRadio = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="after-scenario-pause"] input[type="radio"]',
    )!;
    const stopInput = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="stop-at-ms"]',
    )!;
    expect(pauseRadio.checked).toBe(true);
    expect(stopInput.disabled).toBe(true);
    expect(stopInput.value).toBe('');
    expect(text(fixture, 'blocked')).toBe('');
    expect(disabled(button(fixture, 'start'))).toBe(false);
    expect(pageIntent.get()).toMatchObject({
      scenario: firstScenario,
      after_scenario: 'pause',
    });
    expect(pageIntent.get().stop_at_ms).toBeUndefined();
  });

  it('shows calm guidance for variant and case usage, sends typed params, and restores session.intent on session switch', async () => {
    const appBase = response('app') as { launcher: { version: { features: string[] } } };
    const appWithHandover = {
      ...appBase,
      launcher: {
        ...appBase.launcher,
        version: {
          ...appBase.launcher.version,
          features: [...new Set([...appBase.launcher.version.features, 'scenario-handover'])],
        },
      },
    };
    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(appWithHandover);
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();

    // Variant usage check shows calm guidance without red error count
    const baseCheck = structuredClone(response('check-passed')) as {
      check: Record<string, unknown>;
    };
    (await checkRequest()).flush({
      check: {
        ...baseCheck.check,
        result: 'usage',
        errors: 1,
        variant: null,
        variants: ['small', 'big'],
        findings: [
          {
            severity: 'error',
            code: 'usage',
            file: 'bad-lines.yaml',
            line: 1,
            participant: null,
            network: null,
            message: 'choose a variant',
            detail: null,
          },
        ],
      },
    });
    await settle();
    expect(text(fixture, 'check-outcome')).toContain('バリアントを選んでください。');
    expect(text(fixture, 'check-outcome')).not.toContain('誤り');
    expect(text(fixture, 'blocked')).toContain('バリアントを選んでください。');
    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="check-outcome"]')
        ?.classList.contains('failed'),
    ).toBe(false);

    // Choose variant + scenario -> case usage check shows calm case guidance
    const page = harness.runPage<{
      selectVariant(v: string | null): void;
      selectScenario(s: string | null): void;
      selectCase(c: string | null): void;
    }>(fixture);
    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    page.selectVariant('small');
    page.selectScenario(firstScenario);
    TestBed.tick();
    const caseUsageCheck = await checkRequest();
    expect(caseUsageCheck.request.body).toMatchObject({
      variant: 'small',
      scenario: firstScenario,
    });
    caseUsageCheck.flush({
      check: {
        ...baseCheck.check,
        result: 'usage',
        errors: 1,
        variant: 'small',
        variants: ['small', 'big'],
        findings: [
          {
            severity: 'error',
            code: 'usage',
            file: 'bad-lines.yaml',
            line: null,
            participant: null,
            network: null,
            message: 'choose a case',
            detail: null,
          },
        ],
        scenario: {
          file: firstScenario,
          name: 'cases',
          case: null,
          cases: [
            { name: 'c1', only: null },
            { name: 'big_only', only: ['big'] },
          ],
          steps: 0,
          params: [
            { name: 'throttle', value: 50, from: 'scenario' },
            { name: 'tag', value: '0001', from: 'scenario' },
          ],
          param_meta: [
            { name: 'throttle', type: 'integer' },
            { name: 'tag', type: 'string' },
          ],
        },
      },
    });
    await settle();
    expect(text(fixture, 'check-outcome')).toContain('シナリオのケースを選んでください。');
    expect(text(fixture, 'blocked')).toContain('シナリオのケースを選んでください。');

    // Select case and edit typed params ("0123" stays string, "75" becomes number)
    page.selectCase('c1');
    TestBed.tick();
    const tagInput = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="param-input-tag"]',
    )!;
    tagInput.value = '0123';
    tagInput.dispatchEvent(new Event('input'));
    const thrInput = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="param-input-throttle"]',
    )!;
    thrInput.value = '75';
    thrInput.dispatchEvent(new Event('input'));
    TestBed.tick();

    const typedCheck = await checkRequest();
    expect(typedCheck.request.body).toMatchObject({
      variant: 'small',
      scenario: firstScenario,
      case: 'c1',
      params: { tag: '0123', throttle: 75 },
    });
    expect(
      typeof (typedCheck.request.body as { params: Record<string, unknown> }).params['tag'],
    ).toBe('string');
    expect(
      typeof (typedCheck.request.body as { params: Record<string, unknown> }).params['throttle'],
    ).toBe('number');
    typedCheck.flush({
      check: {
        ...baseCheck.check,
        result: 'passed',
        variant: 'small',
        variants: ['small', 'big'],
        scenario: {
          file: firstScenario,
          name: 'cases',
          case: 'c1',
          cases: [
            { name: 'c1', only: null },
            { name: 'big_only', only: ['big'] },
          ],
          steps: 2,
          params: [
            { name: 'throttle', value: 75, from: 'request_file' },
            { name: 'tag', value: '0123', from: 'request_file' },
          ],
          param_meta: [
            { name: 'throttle', type: 'integer' },
            { name: 'tag', type: 'string' },
          ],
        },
      },
    });
    await settle();

    // Switching to an ended session with session.intent restores after_scenario='pause', variant, case, params,
    // and clicking rerun sends session.intent directly to POST /api/run
    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    const endedIntent = {
      disable: [],
      manual: [],
      variant: 'small',
      scenario: firstScenario,
      case: 'c1',
      params: { tag: '0123', throttle: 75 },
      after_scenario: 'pause',
      speed: 'max',
    };
    harness.fake.last().send({
      type: 'session',
      stream_seq: 50,
      session: {
        ...baseSession,
        id: '42',
        file: 'bad-lines.yaml',
        state: 'ended',
        launcher: {
          mode: 'cold',
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
        allowed: {
          ...(baseSession['allowed'] as Record<string, unknown>),
          start: { ok: true, reason: null, message: null },
        },
        intent: endedIntent,
        scenario: {
          file: firstScenario,
          name: 'cases',
          case: 'c1',
          params: [
            { name: 'throttle', value: 75, from: 'request_file' },
            { name: 'tag', value: '0123', from: 'request_file' },
          ],
          step_count: 1,
          steps: [
            {
              index: 1,
              line: 5,
              kind: 'set',
              text: 'set Engine.engine.throttle = 75',
              status: 'passed',
              start_ms: 0,
              at_ms: 0,
              end_ms: 0,
              code: null,
              message: null,
            },
          ],
          steps_omitted: 0,
          status: 'passed',
          over_at_ms: 100,
        },
        result: {
          vehicle_sil_run: 3,
          file: 'bad-lines.yaml',
          result: 'passed',
          end: 'completed',
          ok: true,
          simulation: 'ended',
          interrupted_by: null,
          errors: 0,
          warnings: 0,
          notes: 0,
          participants: [],
          findings: [],
          timing: null,
          scenario: {
            file: firstScenario,
            name: 'cases',
            case: 'c1',
            params: [
              { name: 'throttle', value: 75, from: 'request_file' },
              { name: 'tag', value: '0123', from: 'request_file' },
            ],
            status: 'passed',
            over_at_ms: 100,
            steps: [],
          },
        },
      },
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 51, run_id: '42', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    await advance(CHECK_DELAY_MS);
    for (const req of harness.http.match('api/check')) req.flush(response('check-passed'));
    answerScenarios();
    await settle();

    // afterScenario was restored to 'pause' from session.intent (not reset to 'stop')
    const pauseRadio = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '[data-testid="after-scenario-pause"] input[type="radio"]',
    )!;
    expect(pauseRadio.checked).toBe(true);

    // Selecting an idle Tier 2 speed before clicking rerun must not alter session.intent.speed or wipe draftSpeed
    button(fixture, 'header-speed-2').click();
    TestBed.tick();
    await advance(CHECK_DELAY_MS);
    for (const req of harness.http.match('api/check')) req.flush(response('check-passed'));
    await settle();
    expect(button(fixture, 'header-speed-2').getAttribute('aria-pressed')).toBe('true');

    // Clicking rerun sends session.intent directly to POST /api/run without consuming draftSpeed
    const runCommands = TestBed.inject(RunCommands);
    expect(runCommands.draftSpeed()).toBe(2);
    button(fixture, 'scenario-rerun').click();
    const rerunReq = harness.http.expectOne('api/run');
    expect(rerunReq.request.body).toEqual({
      file: 'bad-lines.yaml',
      ...endedIntent,
    });
    expect(runCommands.draftSpeed()).toBe(2);
    rerunReq.flush(response('run'));
    await settle();
    expect(button(fixture, 'header-speed-2').getAttribute('aria-pressed')).toBe('true');
  });

  it('clears parameter overrides and invalid drafts on case switch, variant case invalidation, and external session sync', async () => {
    const fixture = await openWithFiles();
    const baseCheck = structuredClone(response('check-passed')) as {
      check: Record<string, unknown>;
    };
    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    const makeCheck = (
      variant: string,
      scenarioCase: string | null,
      throttle: number,
      result: 'passed' | 'usage' = 'passed',
    ) => ({
      check: {
        ...baseCheck.check,
        result,
        errors: result === 'usage' ? 1 : 0,
        variant,
        variants: ['small', 'big'],
        scenario: {
          file: firstScenario,
          name: 'cases',
          case: scenarioCase,
          cases: [
            { name: 'case_a', only: null },
            { name: 'case_b', only: null },
            { name: 'big_only', only: ['big'] },
          ],
          steps: 2,
          params: [{ name: 'throttle', value: throttle, from: 'case' }],
          param_meta: [{ name: 'throttle', type: 'integer' }],
        },
      },
    });
    (await checkRequest()).flush(makeCheck('big', null, 40, 'usage'));
    await settle();

    const page = harness.runPage<{
      selectVariant(v: string | null): void;
      selectScenario(s: string | null): void;
      selectCase(c: string | null): void;
    }>(fixture);
    const thrInput = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
        '[data-testid="param-input-throttle"]',
      )!;

    page.selectVariant('big');
    page.selectScenario(firstScenario);
    page.selectCase('case_a');
    TestBed.tick();
    (await checkRequest()).flush(makeCheck('big', 'case_a', 40));
    await settle();

    // Override throttle in case_a, then switch to case_b -> overrides must not leak
    thrInput().value = '55';
    thrInput().dispatchEvent(new Event('input'));
    TestBed.tick();
    const overrideCheck = await checkRequest();
    expect(overrideCheck.request.body).toMatchObject({
      variant: 'big',
      case: 'case_a',
      params: { throttle: 55 },
    });
    overrideCheck.flush(makeCheck('big', 'case_a', 55));
    await settle();

    page.selectCase('case_b');
    TestBed.tick();
    const caseBCheck = await checkRequest();
    expect((caseBCheck.request.body as Record<string, unknown>)['params']).toBeUndefined();
    expect(caseBCheck.request.body).toMatchObject({ case: 'case_b' });
    caseBCheck.flush(makeCheck('big', 'case_b', 80));
    await settle();
    expect(thrInput().value).toBe('80');

    // Type invalid integer in case_b, then switch back to case_a -> invalid draft must clear
    thrInput().value = '12.5';
    thrInput().dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(text(fixture, 'blocked')).toContain('パラメータの入力値を確認してください。');

    page.selectCase('case_a');
    TestBed.tick();
    const caseACheck = await checkRequest();
    expect((caseACheck.request.body as Record<string, unknown>)['params']).toBeUndefined();
    caseACheck.flush(makeCheck('big', 'case_a', 40));
    await settle();
    expect(thrInput().value).toBe('40');
    expect(text(fixture, 'blocked')).toBe('');

    // Select big_only + override throttle, then switch variant to small -> both case and params clear
    page.selectCase('big_only');
    TestBed.tick();
    (await checkRequest()).flush(makeCheck('big', 'big_only', 90));
    await settle();

    thrInput().value = '88';
    thrInput().dispatchEvent(new Event('input'));
    TestBed.tick();
    (await checkRequest()).flush(makeCheck('big', 'big_only', 88));
    await settle();

    page.selectVariant('small');
    TestBed.tick();
    const smallCheck = await checkRequest();
    expect((smallCheck.request.body as Record<string, unknown>)['case']).toBeUndefined();
    expect((smallCheck.request.body as Record<string, unknown>)['params']).toBeUndefined();
    smallCheck.flush(makeCheck('small', null, 40, 'usage'));
    await settle();

    // External session update while idle refreshes input display to the new intent params
    page.selectCase('case_a');
    TestBed.tick();
    (await checkRequest()).flush(makeCheck('small', 'case_a', 40));
    await settle();
    thrInput().value = '55';
    thrInput().dispatchEvent(new Event('input'));
    TestBed.tick();
    (await checkRequest()).flush(makeCheck('small', 'case_a', 55));
    await settle();

    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    harness.fake.last().send({
      type: 'session',
      stream_seq: 60,
      session: {
        ...baseSession,
        id: '99',
        file: 'bad-lines.yaml',
        state: 'ended',
        launcher: {
          mode: 'cold',
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
        allowed: {
          ...(baseSession['allowed'] as Record<string, unknown>),
          start: { ok: true, reason: null, message: null },
        },
        intent: {
          disable: [],
          manual: [],
          variant: 'small',
          scenario: firstScenario,
          case: 'case_a',
          params: { throttle: 77 },
          speed: 1,
        },
      },
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 61, run_id: '99', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    (await checkRequest()).flush(makeCheck('small', 'case_a', 77));
    await settle();
    expect(thrInput().value).toBe('77');

    // Switching to case_b after an ended case_a session does not apply case_a's session.intent.params
    page.selectCase('case_b');
    TestBed.tick();
    const afterSessionCaseB = await checkRequest();
    expect((afterSessionCaseB.request.body as Record<string, unknown>)['params']).toBeUndefined();
    afterSessionCaseB.flush(makeCheck('small', 'case_b', 80));
    await settle();
    expect(thrInput().value).toBe('80');
  });

  it('clears ?at= initialTimelineCursor when starting or rerunning a session from /?at=<ms>', async () => {
    const initialMap = convertToParamMap({ at: '20' });
    const queryParams$ = new BehaviorSubject(initialMap);
    const routeMock = {
      snapshot: { queryParamMap: initialMap },
      queryParamMap: queryParams$.asObservable(),
    };
    await harness.reconfigure([{ provide: ActivatedRoute, useValue: routeMock }]);
    const router = TestBed.inject(Router);
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));

    const ended = server('ws-pass')[3] as { session: Record<string, unknown> };
    const ok = { ok: true, reason: null, message: null };
    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    const endedSession = (id: string) => ({
      ...ended.session,
      id,
      file: 'bad-lines.yaml',
      state: 'ended',
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      intent: {
        disable: [],
        manual: [],
        scenario: firstScenario,
        speed: 1,
        after_scenario: 'stop',
      },
      scenario: {
        file: firstScenario,
        name: 'cases',
        case: null,
        params: [],
        step_count: 1,
        steps: [
          {
            index: 1,
            line: 5,
            kind: 'set',
            text: 'set',
            status: 'passed',
            start_ms: 0,
            at_ms: 0,
            end_ms: 0,
            code: null,
            message: null,
          },
        ],
        steps_omitted: 0,
        status: 'passed',
        over_at_ms: 100,
      },
      result: {
        vehicle_sil_run: 3,
        file: 'bad-lines.yaml',
        result: 'passed',
        end: 'completed',
        ok: true,
        simulation: 'ended',
        interrupted_by: null,
        errors: 0,
        warnings: 0,
        notes: 0,
        participants: [],
        findings: [],
        timing: null,
        scenario: {
          file: firstScenario,
          name: 'cases',
          case: null,
          params: [],
          status: 'passed',
          over_at_ms: 100,
          steps: [],
        },
      },
    });
    harness.fake.last().open();
    harness.fake.last().send({
      ...(server('ws-pass')[0] as object),
      session: endedSession('42'),
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 1, run_id: '42', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    await advance(CHECK_DELAY_MS);
    for (const req of harness.http.match('api/check')) req.flush(response('check-passed'));
    answerScenarios();
    await settle();

    const page = harness.runPage<{
      initialTimelineCursor: () => number | null;
      selected: () => string | null;
    }>(fixture);
    expect(page.initialTimelineCursor()).toBe(20);

    // Rerunning clears initialTimelineCursor and strips ?at= from URL
    button(fixture, 'scenario-rerun').click();
    harness.http.expectOne('api/run').flush(response('run'));
    expect(page.initialTimelineCursor()).toBeNull();
    expect(navSpy).toHaveBeenCalledWith([], {
      relativeTo: routeMock as unknown as ActivatedRoute,
      queryParams: { at: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });

    const rerunId = (response('run') as { run_id: string }).run_id;
    harness.fake.last().send({ type: 'session', stream_seq: 2, session: endedSession(rerunId) });
    harness.fake.last().send({ type: 'synced', stream_seq: 3, run_id: rerunId, last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    await advance(CHECK_DELAY_MS);
    for (const req of harness.http.match('api/check')) req.flush(response('check-passed'));
    answerScenarios();
    await settle();

    // External session transition while ?at= is set also clears initialTimelineCursor; start() clears ?at= too
    queryParams$.next(convertToParamMap({ at: '35' }));
    TestBed.tick();
    expect(page.initialTimelineCursor()).toBe(35);
    harness.fake.last().send({ type: 'session', stream_seq: 4, session: endedSession('43') });
    harness.fake.last().send({ type: 'synced', stream_seq: 5, run_id: '43', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    await advance(CHECK_DELAY_MS);
    for (const req of harness.http.match('api/check')) req.flush(response('check-passed'));
    answerScenarios();
    await settle();
    expect(page.initialTimelineCursor()).toBeNull();

    queryParams$.next(convertToParamMap({ at: '45' }));
    TestBed.tick();
    expect(page.initialTimelineCursor()).toBe(45);
    expect(page.selected()).not.toBeNull();
    button(fixture, 'start').click();
    TestBed.tick();
    harness.http.expectOne('api/run').flush(response('run'));
    TestBed.tick();
    expect(page.initialTimelineCursor()).toBeNull();
  });

  it('disambiguates stale results with variant/target banners and offers 1-click failure tail rerun CTA', async () => {
    const appBase = response('app') as { launcher: { version: { features: string[] } } };
    const appWithTail = {
      ...appBase,
      launcher: {
        ...appBase.launcher,
        version: {
          ...appBase.launcher.version,
          features: [...new Set([...appBase.launcher.version.features, 'record-after-fail'])],
        },
      },
    };
    const scenariosBody = response('scenarios') as { scenarios: { path: string; name: string }[] };
    const firstScenario = scenariosBody.scenarios[0].path;
    const secondScenario = scenariosBody.scenarios[1]?.path ?? 'scenarios/other.yaml';

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(appWithTail);
    harness.http.expectOne('api/configs').flush(response('configs'));

    const ended = server('ws-pass')[3] as { session: Record<string, unknown> };
    const ok = { ok: true, reason: null, message: null };
    const failedSession = {
      ...ended.session,
      id: '77',
      file: 'bad-lines.yaml',
      state: 'ended',
      allowed: { start: ok, stop: ok, force: ok, save: { ...ok, caution: null } },
      intent: {
        disable: [],
        manual: [],
        variant: 'small',
        scenario: firstScenario,
        speed: 1,
        after_scenario: 'stop',
      },
      scenario: {
        file: firstScenario,
        name: 'fails',
        case: null,
        params: [],
        step_count: 1,
        steps: [
          {
            index: 1,
            line: 5,
            kind: 'expect',
            text: 'expect Engine.rpm ge 100',
            status: 'failed',
            start_ms: 10,
            at_ms: 10,
            end_ms: 10,
            code: 'scenario-failed',
            message: 'failed',
          },
        ],
        steps_omitted: 0,
        status: 'failed',
        over_at_ms: 10,
      },
      result: {
        vehicle_sil_run: 3,
        file: 'bad-lines.yaml',
        result: 'failed',
        end: 'completed',
        ok: false,
        simulation: 'ended',
        interrupted_by: null,
        errors: 1,
        warnings: 0,
        notes: 0,
        participants: [],
        findings: [],
        timing: null,
        scenario: {
          file: firstScenario,
          name: 'fails',
          case: null,
          params: [],
          status: 'failed',
          over_at_ms: 10,
          steps: [],
        },
      },
    };
    harness.fake.last().open();
    harness.fake.last().send({
      ...(server('ws-pass')[0] as object),
      session: failedSession,
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 1, run_id: '77', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    await advance(CHECK_DELAY_MS);
    for (const req of harness.http.match('api/check')) req.flush(response('check-passed'));
    answerScenarios();
    await settle();

    // Variant badges shown on both Scenario and Result cards; no stale banners yet
    expect(text(fixture, 'scenario-variant')).toContain('small');
    expect(text(fixture, 'result-variant')).toContain('small');
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="stale-scenario-result"]'),
    ).toBeNull();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="stale-run-result"]'),
    ).toBeNull();
    expect(button(fixture, 'start').textContent).toContain('開始');

    // Switching scenario marks previous result stale across status bar, scenario card, and result card
    const page = harness.runPage<{
      selectScenario: (s: string | null) => void;
      recordAfterFailMs: () => string;
    }>(fixture);
    page.selectScenario(secondScenario);
    TestBed.tick();
    await advance(CHECK_DELAY_MS);
    for (const req of harness.http.match('api/check')) req.flush(response('check-passed'));
    await settle();
    expect(text(fixture, 'outcome')).toContain('前の実行:');
    expect(button(fixture, 'start').textContent).toContain('開始');
    expect(text(fixture, 'stale-scenario-result')).toContain('bad-lines.yaml (variant: small)');
    expect(text(fixture, 'stale-scenario-result')).toContain(firstScenario);
    expect(text(fixture, 'stale-run-result')).toContain(firstScenario);

    // 1-click failure tail rerun sets recordAfterFailMs='500' and starts with record_after_fail_ms: 500
    // without overwriting session.intent.speed or wiping an unrelated idle draftSpeed
    const runCommands = TestBed.inject(RunCommands);
    button(fixture, 'header-speed-5').click();
    TestBed.tick();
    await advance(CHECK_DELAY_MS);
    for (const req of harness.http.match('api/check')) req.flush(response('check-passed'));
    await settle();
    expect(runCommands.draftSpeed()).toBe(5);
    const tailBtn = button(fixture, 'rerun-with-tail');
    expect(tailBtn.textContent).toContain('+500 ms');
    tailBtn.click();
    const runReq = harness.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({
      file: 'bad-lines.yaml',
      variant: 'small',
      scenario: firstScenario,
      speed: 1,
      record_after_fail_ms: 500,
    });
    expect(runCommands.draftSpeed()).toBe(5);
    runReq.flush(response('run'));
    expect(page.recordAfterFailMs()).toBe('500');

    // Switching scenarios preserves recordAfterFailMs on the same config file
    page.selectScenario(firstScenario);
    TestBed.tick();
    expect(page.recordAfterFailMs()).toBe('500');
  });

  it('allows Tier 2 header-freerun override to unblock scenario errors and start FreeRun without altering RunPage selection', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    const scenariosList = (response('scenarios') as { scenarios: { path: string }[] }).scenarios;
    const firstScenario = scenariosList[0].path;
    const page = harness.runPage<{
      scenarioChoice: () => string | null;
      selectScenario: (s: string | null) => void;
    }>(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const freeRunBtn = button(fixture, 'header-freerun');
    // Without a scenario selected, header-freerun glows as active FreeRun and is disabled
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
    expect(freeRunBtn.disabled).toBe(true);

    // Select a scenario and enter an invalid parameter value (Start is blocked on /)
    const baseCheck = response('check-passed') as { check: Record<string, unknown> };
    page.selectScenario(firstScenario);
    TestBed.tick();
    (await checkRequest()).flush({
      check: {
        ...baseCheck.check,
        result: 'passed',
        errors: 0,
        scenario: {
          file: firstScenario,
          name: 'fails',
          case: null,
          cases: [],
          steps: 0,
          params: [{ name: 'throttle', value: 50, from: 'scenario' }],
          param_meta: [{ name: 'throttle', type: 'integer' }],
        },
      },
    });
    await settle();
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('false');
    expect(freeRunBtn.disabled).toBe(false);
    const thrInput = host.querySelector<HTMLInputElement>('[data-testid="param-input-throttle"]')!;
    thrInput.value = 'abc';
    thrInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(page.scenarioChoice()).toBe(firstScenario);
    expect(disabled(button(fixture, 'start'))).toBe(true);

    // Enable Tier 2 FreeRun override -> check re-runs without scenario fields, RunPage keeps saved scenario, Start unblocks
    freeRunBtn.click();
    TestBed.tick();
    const freeRunCheck = await checkRequest();
    expect((freeRunCheck.request.body as Record<string, unknown>)['scenario']).toBeUndefined();
    expect((freeRunCheck.request.body as Record<string, unknown>)['case']).toBeUndefined();
    expect((freeRunCheck.request.body as Record<string, unknown>)['params']).toBeUndefined();
    freeRunCheck.flush(response('check-passed'));
    await settle();
    await advance(1);
    await settle();
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
    expect(page.scenarioChoice()).toBe(firstScenario);
    expect(disabled(button(fixture, 'start'))).toBe(false);

    button(fixture, 'start').click();
    const runReq = harness.http.expectOne('api/run');
    expect((runReq.request.body as Record<string, unknown>)['scenario']).toBeUndefined();
    expect((runReq.request.body as Record<string, unknown>)['case']).toBeUndefined();
    expect((runReq.request.body as Record<string, unknown>)['params']).toBeUndefined();
    expect((runReq.request.body as Record<string, unknown>)['after_scenario']).toBeUndefined();
    expect(host.querySelector('[data-testid="header-freerun"]')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(page.scenarioChoice()).toBe(firstScenario);
  });

  it('rechecks FreeRun intent and enables Start when a scenario fails check with missing required params', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    const scenariosList = (response('scenarios') as { scenarios: { path: string }[] }).scenarios;
    const firstScenario = scenariosList[0].path;
    const page = harness.runPage<{
      scenarioChoice: () => string | null;
      selectScenario: (s: string | null) => void;
    }>(fixture);
    const freeRunBtn = button(fixture, 'header-freerun');
    const baseCheck = response('check-passed') as { check: Record<string, unknown> };

    page.selectScenario(firstScenario);
    TestBed.tick();
    const scenarioCheck = await checkRequest();
    expect(scenarioCheck.request.body).toMatchObject({ scenario: firstScenario });
    scenarioCheck.flush({
      check: {
        ...baseCheck.check,
        result: 'failed',
        errors: 1,
        findings: [
          {
            severity: 'error',
            code: 'missing-scenario-param',
            file: firstScenario,
            line: null,
            participant: null,
            network: null,
            message: 'missing required parameter throttle',
            detail: null,
          },
        ],
        scenario: {
          file: firstScenario,
          name: 'fails',
          case: null,
          cases: [],
          steps: 0,
          params: [],
          param_meta: [{ name: 'throttle', type: 'integer', required: true }],
          missing_params: ['throttle'],
        },
      },
    });
    await settle();
    expect(button(fixture, 'start').getAttribute('aria-disabled')).toBe('true');

    freeRunBtn.click();
    TestBed.tick();
    const freeRunCheck = await checkRequest();
    expect((freeRunCheck.request.body as Record<string, unknown>)['scenario']).toBeUndefined();
    expect((freeRunCheck.request.body as Record<string, unknown>)['params']).toBeUndefined();
    freeRunCheck.flush(response('check-passed'));
    await settle();
    await advance(1);
    await settle();

    expect(button(fixture, 'start').getAttribute('aria-disabled')).toBeNull();
    expect(page.scenarioChoice()).toBe(firstScenario);

    button(fixture, 'start').click();
    const runReq = harness.http.expectOne('api/run');
    expect((runReq.request.body as Record<string, unknown>)['scenario']).toBeUndefined();
    expect((runReq.request.body as Record<string, unknown>)['params']).toBeUndefined();
  });
});
