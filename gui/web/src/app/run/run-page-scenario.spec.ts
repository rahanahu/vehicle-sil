import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client';
import { pageIntent } from '@vehicle-sil/gui-client/elements';
import { BehaviorSubject } from 'rxjs';
import { RunCommands } from '../core/session/run-commands';
import { useRunPageHarness } from './run-page-test-harness';

interface Page {
  selectFile(f: string): void;
  selectScenario(s: string | null): void;
  selectVariant(v: string | null): void;
  selectCase(c: string | null): void;
}

describe('RunPage: scenarios, handover, variants, and parameters', () => {
  const harness = useRunPageHarness();
  const {
    response,
    server,
    text,
    button,
    disabled,
    element,
    type,
    body,
    advance,
    settle,
    checkRequest,
    passCheck,
    flushChecks,
    checkWith,
    openWithFiles,
  } = harness;

  /** 終わったシナリオの実行のセッション（要約の `scenario` と `result` を、実行に合わせて作る）。 */
  const scenarioSession = (options: {
    id: string;
    intent: Record<string, unknown>;
    name?: string;
    scenarioCase?: string | null;
    params?: object[];
    failed?: boolean;
  }) => {
    const {
      id,
      intent,
      name = 'cases',
      scenarioCase = null,
      params = [],
      failed = false,
    } = options;
    const file = intent['scenario'] as string;
    const status = failed ? 'failed' : 'passed';
    const overAt = failed ? 10 : 100;
    return harness.endedSession({
      id,
      intent,
      scenario: {
        file,
        name,
        case: scenarioCase,
        params,
        step_count: 1,
        steps: [
          {
            index: 1,
            line: 5,
            kind: failed ? 'expect' : 'set',
            text: failed ? 'expect Engine.rpm ge 100' : 'set',
            status,
            start_ms: failed ? 10 : 0,
            at_ms: failed ? 10 : 0,
            end_ms: failed ? 10 : 0,
            code: failed ? 'scenario-failed' : null,
            message: failed ? 'failed' : null,
          },
        ],
        steps_omitted: 0,
        status,
        over_at_ms: overAt,
      },
      result: {
        vehicle_sil_run: 3,
        file: 'bad-lines.yaml',
        result: status,
        end: 'completed',
        ok: !failed,
        simulation: 'ended',
        interrupted_by: null,
        errors: failed ? 1 : 0,
        warnings: 0,
        notes: 0,
        participants: [],
        findings: [],
        timing: null,
        scenario: {
          file,
          name,
          case: scenarioCase,
          params,
          status,
          over_at_ms: overAt,
          steps: [],
        },
      },
    });
  };

  it('controls after_scenario handover option, omits stop_at_ms on pause, and disables handover when unsupported', async () => {
    const scenario = harness.scenarioPath();
    const fixture = await openWithFiles({ app: harness.appWith('scenario-handover') });
    await passCheck();
    // No after-scenario selector when no scenario is chosen
    expect(element(fixture, 'after-scenario')).toBeNull();

    // Enter invalid stopAt first ('0') and select a scenario
    const stopInput = element<HTMLInputElement>(fixture, 'stop-at-ms');
    type(stopInput, '0', true);
    expect(disabled(button(fixture, 'start'))).toBe(true);
    harness.runPage<Page>(fixture).selectScenario(scenario);
    await passCheck();

    // Default is 'stop', which keeps stop_at_ms validation active and omits after_scenario
    expect(element(fixture, 'after-scenario')).not.toBeNull();
    expect(disabled(button(fixture, 'start'))).toBe(true);

    // Fix stopAt to '1003', verify it sends stop_at_ms when 'stop' is chosen
    type(stopInput, '1003');
    const stopCheck = await checkRequest();
    expect(stopCheck.request.body).toEqual({
      file: 'bad-lines.yaml',
      disable: [],
      manual: [],
      scenario,
      speed: 1,
      stop_at_ms: 1003,
    });
    stopCheck.flush(response('check-passed'));
    await settle();

    // Switch to 'pause' (handover): stop-at-ms becomes disabled/cleared, stop_at_ms omitted everywhere
    element(fixture, 'after-scenario-pause', 'input[type="radio"]').click();
    TestBed.tick();
    expect(stopInput.disabled).toBe(true);
    expect(stopInput.value).toBe('');
    expect(pageIntent.get()).toMatchObject({ scenario, after_scenario: 'pause' });
    expect(pageIntent.get().stop_at_ms).toBeUndefined();
    const pauseCheck = await checkRequest();
    const handover = {
      file: 'bad-lines.yaml',
      disable: [],
      manual: [],
      scenario,
      after_scenario: 'pause',
      speed: 1,
    };
    expect(pauseCheck.request.body).toEqual(handover);
    pauseCheck.flush(response('check-passed'));
    await advance(1);
    await settle();
    expect(disabled(button(fixture, 'start'))).toBe(false);
    button(fixture, 'start').click();
    const runReq = harness.http.expectOne('api/run');
    expect(runReq.request.body).toEqual({
      ...handover,
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    runReq.flush(response('run'));
  });

  it('keeps time controls and shows handover badge when handed over, and hides it on non-handover outcomes', async () => {
    const fixture = await openWithFiles();
    await passCheck();

    const ok = { ok: true, reason: null, message: null, caution: null };
    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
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
      scenario: {
        file: 'scenarios/a.yaml',
        name: 'a',
        step_count: 1,
        steps: [],
        steps_omitted: 0,
        status: null,
        over_at_ms: null,
      },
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
    expect(element(fixture, 'time-card')).not.toBeNull();
    expect(element(fixture, 'result-card')).toBeNull();

    // Crashed session never shows handover badge
    harness.fake.last().send({
      type: 'session',
      stream_seq: 12,
      session: {
        ...runningHandoverSummary,
        state: 'ended',
        launcher: { ...runningHandoverSummary.launcher, running: false, exit_code: 1 },
      },
    });
    await advance(BATCH_MS);
    TestBed.tick();
    await flushChecks();
    expect(element(fixture, 'scenario-handover')).toBeNull();
  });

  it('preserves carried afterScenario pause and keeps stopAt disabled/omitted across language switch when selected file differs from session file', async () => {
    const scenario = harness.scenarioPath();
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
          scenario,
          afterScenario: 'pause',
          logSource: '',
        },
      }),
    );
    // ws-pass[3] has session id '1' and file 'simulation.yaml' (!== 'forever.yaml')
    const ended = harness.endedSession({
      file: 'simulation.yaml',
      ended_at: '2026-01-01T00:00:01Z',
    });
    const fixture = await openWithFiles({
      app: harness.appWith('scenario-handover'),
      ws: [
        ...server('ws-pass').slice(0, 2),
        { type: 'session', stream_seq: 3, session: ended },
        { type: 'synced', stream_seq: 99, run_id: '1', last_seq: 1 },
      ],
    });

    const checkReq = await checkRequest();
    expect(checkReq.request.body).toEqual({
      file: 'forever.yaml',
      disable: [],
      manual: [],
      scenario,
      after_scenario: 'pause',
      speed: 1,
    });
    checkReq.flush(response('check-passed'));
    await advance(1);
    await settle();

    const stopInput = element<HTMLInputElement>(fixture, 'stop-at-ms');
    expect(element<HTMLInputElement>(fixture, 'after-scenario-pause', 'input').checked).toBe(true);
    expect(stopInput.disabled).toBe(true);
    expect(stopInput.value).toBe('');
    expect(text(fixture, 'blocked')).toBe('');
    expect(disabled(button(fixture, 'start'))).toBe(false);
    expect(pageIntent.get()).toMatchObject({ scenario, after_scenario: 'pause' });
    expect(pageIntent.get().stop_at_ms).toBeUndefined();
  });

  it('shows calm guidance for variant and case usage, sends typed params, and restores session.intent on session switch', async () => {
    const scenario = harness.scenarioPath();
    const fixture = await openWithFiles({ app: harness.appWith('scenario-handover') });
    const variants = ['small', 'big'];
    const usageFinding = (message: string, line: number | null) => ({
      severity: 'error',
      code: 'usage',
      file: 'bad-lines.yaml',
      line,
      participant: null,
      network: null,
      message,
      detail: null,
    });
    const cases = [
      { name: 'c1', only: null },
      { name: 'big_only', only: ['big'] },
    ];
    const params = (throttle: number, tag: string, from: string) => [
      { name: 'throttle', value: throttle, from },
      { name: 'tag', value: tag, from },
    ];
    const paramMeta = [
      { name: 'throttle', type: 'integer' },
      { name: 'tag', type: 'string' },
    ];

    // Variant usage check shows calm guidance without red error count
    (await checkRequest()).flush(
      checkWith({
        result: 'usage',
        errors: 1,
        variant: null,
        variants,
        findings: [usageFinding('choose a variant', 1)],
      }),
    );
    await settle();
    expect(text(fixture, 'check-outcome')).toContain('バリアントを選んでください。');
    expect(text(fixture, 'check-outcome')).not.toContain('誤り');
    expect(text(fixture, 'blocked')).toContain('バリアントを選んでください。');
    expect(element(fixture, 'check-outcome').classList.contains('failed')).toBe(false);

    // Choose variant + scenario -> case usage check shows calm case guidance
    const page = harness.runPage<Page>(fixture);
    page.selectVariant('small');
    page.selectScenario(scenario);
    const caseUsageCheck = await checkRequest();
    expect(caseUsageCheck.request.body).toMatchObject({ variant: 'small', scenario });
    caseUsageCheck.flush(
      checkWith({
        result: 'usage',
        errors: 1,
        variant: 'small',
        variants,
        findings: [usageFinding('choose a case', null)],
        scenario: {
          file: scenario,
          name: 'cases',
          case: null,
          cases,
          steps: 0,
          params: params(50, '0001', 'scenario'),
          param_meta: paramMeta,
        },
      }),
    );
    await settle();
    expect(text(fixture, 'check-outcome')).toContain('シナリオのケースを選んでください。');
    expect(text(fixture, 'blocked')).toContain('シナリオのケースを選んでください。');

    // Select case and edit typed params ("0123" stays string, "75" becomes number)
    page.selectCase('c1');
    type(element(fixture, 'param-input-tag'), '0123');
    type(element(fixture, 'param-input-throttle'), '75');
    const typedCheck = await checkRequest();
    expect(typedCheck.request.body).toMatchObject({
      variant: 'small',
      scenario,
      case: 'c1',
      params: { tag: '0123', throttle: 75 },
    });
    const sent = body(typedCheck)['params'] as Record<string, unknown>;
    expect(typeof sent['tag']).toBe('string');
    expect(typeof sent['throttle']).toBe('number');
    typedCheck.flush(
      checkWith({
        result: 'passed',
        variant: 'small',
        variants,
        scenario: {
          file: scenario,
          name: 'cases',
          case: 'c1',
          cases,
          steps: 2,
          params: params(75, '0123', 'request_file'),
          param_meta: paramMeta,
        },
      }),
    );
    await settle();

    // Switching to an ended session with session.intent restores after_scenario='pause', variant, case, params,
    // and clicking rerun sends session.intent directly to POST /api/run
    const endedIntent = {
      disable: [],
      manual: [],
      variant: 'small',
      scenario,
      case: 'c1',
      params: { tag: '0123', throttle: 75 },
      after_scenario: 'pause',
      speed: 'max',
    };
    await harness.sendSession(
      scenarioSession({
        id: '42',
        intent: endedIntent,
        scenarioCase: 'c1',
        params: params(75, '0123', 'request_file'),
      }),
      50,
    );
    await flushChecks();

    // afterScenario was restored to 'pause' from session.intent (not reset to 'stop')
    expect(element<HTMLInputElement>(fixture, 'after-scenario-pause', 'input').checked).toBe(true);

    // Selecting an idle Tier 2 speed before clicking rerun must not alter session.intent.speed or wipe draftSpeed
    button(fixture, 'header-speed-2').click();
    TestBed.tick();
    await flushChecks();
    expect(button(fixture, 'header-speed-2').getAttribute('aria-pressed')).toBe('true');

    // Clicking rerun sends session.intent directly to POST /api/run without consuming draftSpeed
    const runCommands = TestBed.inject(RunCommands);
    expect(runCommands.draftSpeed()).toBe(2);
    button(fixture, 'scenario-rerun').click();
    const rerunReq = harness.http.expectOne('api/run');
    expect(rerunReq.request.body).toEqual({
      file: 'bad-lines.yaml',
      ...endedIntent,
      if_current: { instance: '0123456789abcdef', run_id: '42' },
    });
    expect(runCommands.draftSpeed()).toBe(2);
    rerunReq.flush(response('run'));
    await settle();
    expect(button(fixture, 'header-speed-2').getAttribute('aria-pressed')).toBe('true');
  });

  it('clears parameter overrides and invalid drafts on case switch, variant case invalidation, and external session sync', async () => {
    const scenario = harness.scenarioPath();
    const fixture = await openWithFiles();
    const makeCheck = (
      variant: string,
      scenarioCase: string | null,
      throttle: number,
      result: 'passed' | 'usage' = 'passed',
    ) =>
      checkWith({
        result,
        errors: result === 'usage' ? 1 : 0,
        variant,
        variants: ['small', 'big'],
        scenario: {
          file: scenario,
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
      });
    await passCheck(makeCheck('big', null, 40, 'usage'));

    const page = harness.runPage<Page>(fixture);
    const thrInput = () => element<HTMLInputElement>(fixture, 'param-input-throttle');

    page.selectVariant('big');
    page.selectScenario(scenario);
    page.selectCase('case_a');
    await passCheck(makeCheck('big', 'case_a', 40));

    // Override throttle in case_a, then switch to case_b -> overrides must not leak
    type(thrInput(), '55');
    const overrideCheck = await checkRequest();
    expect(overrideCheck.request.body).toMatchObject({
      variant: 'big',
      case: 'case_a',
      params: { throttle: 55 },
    });
    overrideCheck.flush(makeCheck('big', 'case_a', 55));
    await settle();

    page.selectCase('case_b');
    const caseBCheck = await checkRequest();
    expect(body(caseBCheck)['params']).toBeUndefined();
    expect(caseBCheck.request.body).toMatchObject({ case: 'case_b' });
    caseBCheck.flush(makeCheck('big', 'case_b', 80));
    await settle();
    expect(thrInput().value).toBe('80');

    // Type invalid integer in case_b, then switch back to case_a -> invalid draft must clear
    type(thrInput(), '12.5');
    expect(text(fixture, 'blocked')).toContain('パラメータの入力値を確認してください。');
    page.selectCase('case_a');
    const caseACheck = await checkRequest();
    expect(body(caseACheck)['params']).toBeUndefined();
    caseACheck.flush(makeCheck('big', 'case_a', 40));
    await settle();
    expect(thrInput().value).toBe('40');
    expect(text(fixture, 'blocked')).toBe('');

    // Select big_only + override throttle, then switch variant to small -> both case and params clear
    page.selectCase('big_only');
    await passCheck(makeCheck('big', 'big_only', 90));
    type(thrInput(), '88');
    await passCheck(makeCheck('big', 'big_only', 88));
    page.selectVariant('small');
    const smallCheck = await checkRequest();
    expect(body(smallCheck)['case']).toBeUndefined();
    expect(body(smallCheck)['params']).toBeUndefined();
    smallCheck.flush(makeCheck('small', null, 40, 'usage'));
    await settle();

    // External session update while idle refreshes input display to the new intent params
    page.selectCase('case_a');
    await passCheck(makeCheck('small', 'case_a', 40));
    type(thrInput(), '55');
    await passCheck(makeCheck('small', 'case_a', 55));
    await harness.sendSession(
      harness.endedSession({
        id: '99',
        intent: {
          disable: [],
          manual: [],
          variant: 'small',
          scenario,
          case: 'case_a',
          params: { throttle: 77 },
          speed: 1,
        },
      }),
      60,
    );
    await passCheck(makeCheck('small', 'case_a', 77));
    expect(thrInput().value).toBe('77');

    // Switching to case_b after an ended case_a session does not apply case_a's session.intent.params
    page.selectCase('case_b');
    const afterSessionCaseB = await checkRequest();
    expect(body(afterSessionCaseB)['params']).toBeUndefined();
    afterSessionCaseB.flush(makeCheck('small', 'case_b', 80));
    await settle();
    expect(thrInput().value).toBe('80');
  });

  it('clears ?at= initialTimelineCursor when starting or rerunning a session from /?at=<ms>', async () => {
    const scenario = harness.scenarioPath();
    const initialMap = convertToParamMap({ at: '20' });
    const queryParams$ = new BehaviorSubject(initialMap);
    const routeMock = {
      snapshot: { queryParamMap: initialMap },
      queryParamMap: queryParams$.asObservable(),
    };
    await harness.reconfigure([{ provide: ActivatedRoute, useValue: routeMock }]);
    const navSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const endedAt = (id: string) =>
      scenarioSession({
        id,
        intent: { disable: [], manual: [], scenario, speed: 1, after_scenario: 'stop' },
      });

    const fixture = await openWithFiles({
      ws: [
        { ...(server('ws-pass')[0] as object), session: endedAt('42') },
        { type: 'synced', stream_seq: 1, run_id: '42', last_seq: 1 },
      ],
    });
    await flushChecks();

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

    await harness.sendSession(endedAt((response('run') as { run_id: string }).run_id), 2);
    await flushChecks();

    // External session transition while ?at= is set also clears initialTimelineCursor; start() clears ?at= too
    queryParams$.next(convertToParamMap({ at: '35' }));
    TestBed.tick();
    expect(page.initialTimelineCursor()).toBe(35);
    await harness.sendSession(endedAt('43'), 4);
    await flushChecks();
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
    const firstScenario = harness.scenarioPath();
    const secondScenario = harness.scenarioPath(1);
    const fixture = await openWithFiles({
      app: harness.appWith('record-after-fail'),
      ws: [
        {
          ...(server('ws-pass')[0] as object),
          session: scenarioSession({
            id: '77',
            name: 'fails',
            failed: true,
            intent: {
              disable: [],
              manual: [],
              variant: 'small',
              scenario: firstScenario,
              speed: 1,
              after_scenario: 'stop',
            },
          }),
        },
        { type: 'synced', stream_seq: 1, run_id: '77', last_seq: 1 },
      ],
    });
    await flushChecks();

    // Variant badges shown on both Scenario and Result cards; no stale banners yet
    expect(text(fixture, 'scenario-variant')).toContain('small');
    expect(text(fixture, 'result-variant')).toContain('small');
    expect(element(fixture, 'stale-scenario-result')).toBeNull();
    expect(element(fixture, 'stale-run-result')).toBeNull();
    expect(button(fixture, 'start').textContent).toContain('開始');

    // Switching scenario marks previous result stale across status bar, scenario card, and result card
    const page = harness.runPage<{
      selectScenario: (s: string | null) => void;
      recordAfterFailMs: () => string;
    }>(fixture);
    page.selectScenario(secondScenario);
    await flushChecks();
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
    await flushChecks();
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

  describe('Tier 2 header-freerun override', () => {
    const scenarioBlock = (scenario: string, fields: Record<string, unknown>) => ({
      file: scenario,
      name: 'fails',
      case: null,
      cases: [],
      steps: 0,
      ...fields,
    });
    const expectNoScenarioFields = (request: { request: { body: unknown } }) => {
      for (const field of ['scenario', 'case', 'params']) {
        expect(body(request)[field]).toBeUndefined();
      }
    };

    it('unblocks scenario errors and starts FreeRun without altering RunPage selection', async () => {
      const scenario = harness.scenarioPath();
      const fixture = await openWithFiles();
      await passCheck();
      const page = harness.runPage<Page & { scenarioChoice: () => string | null }>(fixture);
      const freeRunBtn = button(fixture, 'header-freerun');
      // Without a scenario selected, header-freerun glows as active FreeRun and is disabled
      expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
      expect(freeRunBtn.disabled).toBe(true);

      // Select a scenario and enter an invalid parameter value (Start is blocked)
      page.selectScenario(scenario);
      await passCheck(
        checkWith({
          result: 'passed',
          errors: 0,
          scenario: scenarioBlock(scenario, {
            params: [{ name: 'throttle', value: 50, from: 'scenario' }],
            param_meta: [{ name: 'throttle', type: 'integer' }],
          }),
        }),
      );
      expect(freeRunBtn.getAttribute('aria-pressed')).toBe('false');
      expect(freeRunBtn.disabled).toBe(false);
      type(element(fixture, 'param-input-throttle'), 'abc');
      expect(page.scenarioChoice()).toBe(scenario);
      expect(disabled(button(fixture, 'start'))).toBe(true);

      // Enable Tier 2 FreeRun override -> check re-runs without scenario fields, RunPage keeps saved scenario, Start unblocks
      freeRunBtn.click();
      TestBed.tick();
      const freeRunCheck = await checkRequest();
      expectNoScenarioFields(freeRunCheck);
      freeRunCheck.flush(response('check-passed'));
      await settle();
      expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
      expect(page.scenarioChoice()).toBe(scenario);
      await advance(1);
      await settle();
      expect(disabled(button(fixture, 'start'))).toBe(false);

      button(fixture, 'start').click();
      const runReq = harness.http.expectOne('api/run');
      expectNoScenarioFields(runReq);
      expect(body(runReq)['after_scenario']).toBeUndefined();
      expect(page.scenarioChoice()).toBe(scenario);
    });

    it('rechecks FreeRun intent and enables Start when a scenario fails check with missing required params', async () => {
      const scenario = harness.scenarioPath();
      const fixture = await openWithFiles();
      await passCheck();
      const page = harness.runPage<Page & { scenarioChoice: () => string | null }>(fixture);

      page.selectScenario(scenario);
      const scenarioReq = await checkRequest();
      expect(scenarioReq.request.body).toMatchObject({ scenario });
      scenarioReq.flush(
        checkWith({
          result: 'failed',
          errors: 1,
          findings: [
            {
              severity: 'error',
              code: 'missing-scenario-param',
              file: scenario,
              line: null,
              participant: null,
              network: null,
              message: 'missing required parameter throttle',
              detail: null,
            },
          ],
          scenario: scenarioBlock(scenario, {
            params: [],
            param_meta: [{ name: 'throttle', type: 'integer', required: true }],
            missing_params: ['throttle'],
          }),
        }),
      );
      await settle();
      expect(button(fixture, 'start').getAttribute('aria-disabled')).toBe('true');

      button(fixture, 'header-freerun').click();
      TestBed.tick();
      const freeRunCheck = await checkRequest();
      expect(body(freeRunCheck)['scenario']).toBeUndefined();
      expect(body(freeRunCheck)['params']).toBeUndefined();
      freeRunCheck.flush(response('check-passed'));
      await settle();
      await advance(1);
      await settle();
      expect(button(fixture, 'start').getAttribute('aria-disabled')).toBeNull();
      expect(page.scenarioChoice()).toBe(scenario);

      button(fixture, 'start').click();
      const runReq = harness.http.expectOne('api/run');
      expect(body(runReq)['scenario']).toBeUndefined();
      expect(body(runReq)['params']).toBeUndefined();
    });
  });
});
