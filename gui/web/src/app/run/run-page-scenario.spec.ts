import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { BehaviorSubject } from 'rxjs';
import { RunCommands } from '../core/session/run-commands';
import { SimulationTime } from '../core/session/simulation-time';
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
      scenario,
      stop_at_ms: 1003,
    });
    stopCheck.flush(response('check-passed'));
    await settle();

    // Switch to 'pause' (handover): stop-at-ms becomes disabled/cleared, stop_at_ms omitted everywhere
    const commands = TestBed.inject(RunCommands);
    element(fixture, 'after-scenario-pause', 'input[type="radio"]').click();
    TestBed.tick();
    expect(stopInput.disabled).toBe(true);
    expect(stopInput.value).toBe('');
    expect(commands.draftSnapshot().checkRequest?.intent).toMatchObject({
      scenario,
      after_scenario: 'pause',
    });
    expect(commands.draftSnapshot().checkRequest?.intent.stop_at_ms).toBeUndefined();
    const pauseCheck = await checkRequest();
    const handover = {
      file: 'bad-lines.yaml',
      disable: [],
      scenario,
      after_scenario: 'pause',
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
      scenario,
      after_scenario: 'pause',
      speed: 1,
    });
    checkReq.flush(response('check-passed'));
    await advance(1);
    await settle();

    const commands = TestBed.inject(RunCommands);
    const stopInput = element<HTMLInputElement>(fixture, 'stop-at-ms');
    expect(element<HTMLInputElement>(fixture, 'after-scenario-pause', 'input').checked).toBe(true);
    expect(stopInput.disabled).toBe(true);
    expect(stopInput.value).toBe('');
    expect(text(fixture, 'blocked')).toBe('');
    expect(disabled(button(fixture, 'start'))).toBe(false);
    expect(commands.draftSnapshot().checkRequest?.intent).toMatchObject({
      scenario,
      after_scenario: 'pause',
    });
    expect(commands.draftSnapshot().checkRequest?.intent.stop_at_ms).toBeUndefined();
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
    // while reset continues to address the registered session.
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

    // Incoming ended session does NOT overwrite the operator's LaunchDraft (D7)
    expect(element<HTMLInputElement>(fixture, 'after-scenario-pause', 'input').checked).toBe(false);

    // Selecting an idle speed sets the next launch target without mutating the recorded intent.
    button(fixture, 'header-speed-2').click();
    TestBed.tick();
    await flushChecks();
    expect(button(fixture, 'header-speed-2').getAttribute('aria-pressed')).toBe('true');

    // Reset uses the captured run and the shared launch controller.
    const runCommands = TestBed.inject(RunCommands);
    const reset = vi.spyOn(runCommands, 'resetRun').mockResolvedValue(undefined);
    button(fixture, 'reset-run').click();
    expect(reset).toHaveBeenCalledWith({ instance: '0123456789abcdef', run_id: '42' });
    expect(runCommands.speedView().preferred).toBe(2);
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

    // External session update while idle does NOT overwrite operator's LaunchDraft params (D7)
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
    await settle();
    expect(thrInput().value).toBe('55');

    // Switching to case_b clears params via LaunchDraft reducer
    page.selectCase('case_b');
    const afterSessionCaseB = await checkRequest();
    expect(body(afterSessionCaseB)['params']).toBeUndefined();
    afterSessionCaseB.flush(makeCheck('small', 'case_b', 80));
    await settle();
    expect(thrInput().value).toBe('80');
  });

  it('clears ?at= initialTimelineCursor on session transition and start', async () => {
    const scenario = harness.scenarioPath();
    const initialMap = convertToParamMap({ at: '20' });
    const queryParams$ = new BehaviorSubject(initialMap);
    const routeMock = {
      snapshot: { queryParamMap: initialMap },
      queryParamMap: queryParams$.asObservable(),
    };
    await harness.reconfigure([{ provide: ActivatedRoute, useValue: routeMock }]);
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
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

    // Session transition after reset clears the old cursor.
    const reset = vi.spyOn(TestBed.inject(RunCommands), 'resetRun').mockResolvedValue(undefined);
    button(fixture, 'reset-run').click();
    expect(reset).toHaveBeenCalledWith({ instance: '0123456789abcdef', run_id: '42' });
    await harness.sendSession(endedAt('44'), 2);
    await flushChecks();
    expect(page.initialTimelineCursor()).toBeNull();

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

  it('disambiguates stale results and offers a single reset action', async () => {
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

    // Variant badges shown on both Scenario and Result cards; draft differs from ended session until matching target is chosen
    expect(text(fixture, 'scenario-variant')).toContain('small');
    expect(text(fixture, 'result-variant')).toContain('small');
    expect(element(fixture, 'stale-scenario-result')).not.toBeNull();

    const page = harness.runPage<{
      selectVariant: (v: string | null) => void;
      selectScenario: (s: string | null) => void;
      recordAfterFailMs: () => string;
    }>(fixture);
    page.selectVariant('small');
    page.selectScenario(firstScenario);
    await flushChecks();
    expect(element(fixture, 'stale-scenario-result')).toBeNull();
    expect(element(fixture, 'stale-run-result')).toBeNull();
    expect(button(fixture, 'start').textContent).toContain('開始');

    // Switching scenario marks previous result stale across status bar, scenario card, and result card
    page.selectScenario(secondScenario);
    await flushChecks();
    expect(text(fixture, 'outcome')).toContain('前の実行:');
    expect(button(fixture, 'start').textContent).toContain('開始');
    expect(text(fixture, 'stale-scenario-result')).toContain('bad-lines.yaml (variant: small)');
    expect(text(fixture, 'stale-scenario-result')).toContain(firstScenario);
    expect(text(fixture, 'stale-run-result')).toContain(firstScenario);

    // Reset remains the sole restart action for a failed scenario.
    expect(element(fixture, 'rerun-with-tail')).toBeNull();
    expect(element(fixture, 'scenario-rerun')).toBeNull();
    const reset = vi.spyOn(TestBed.inject(RunCommands), 'resetRun').mockResolvedValue(undefined);
    button(fixture, 'reset-run').click();
    expect(reset).toHaveBeenCalledTimes(1);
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

    it('enables start-paused while FreeRun is ON and preserves scenario across a full FreeRun start/stop cycle (D6 regressions a & b)', async () => {
      const scenario = harness.scenarioPath();
      const fixture = await openWithFiles();
      TestBed.inject(SimulationTime);
      const commands = TestBed.inject(RunCommands);
      await passCheck();

      const page = harness.runPage<Page & { scenarioChoice: () => string | null }>(fixture);
      const startPausedBox = () =>
        element<HTMLInputElement>(fixture, 'start-paused', 'input[type="checkbox"]');
      const freeRunBtn = button(fixture, 'header-freerun');

      // Select scenario -> start-paused stays interactive (never disabled); checking it refuses Start with explicit reason
      page.selectScenario(scenario);
      await passCheck();
      expect(startPausedBox().disabled).toBe(false);

      // D6 Bug (a): Toggle FreeRun ON -> start-paused forwards start_paused: true
      freeRunBtn.click();
      TestBed.tick();
      expect(startPausedBox().disabled).toBe(false);
      startPausedBox().click();
      TestBed.tick();
      const freeCheck = await checkRequest();
      expect(body(freeCheck)['scenario']).toBeUndefined();
      expect(body(freeCheck)['start_paused']).toBe(true);
      freeCheck.flush(response('check-passed'));
      await advance(1);
      await settle();

      // Start FreeRun session and receive running + ended session events without scenario
      button(fixture, 'start').click();
      const runReq = harness.http.expectOne('api/run');
      expect(body(runReq)['scenario']).toBeUndefined();
      expect(body(runReq)['start_paused']).toBe(true);
      runReq.flush(response('run'));

      const runningBase = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
      await harness.sendSession(
        {
          ...runningBase,
          id: 'freerun-1',
          file: 'bad-lines.yaml',
          state: 'running',
          scenario: null,
          intent: { disable: [], start_paused: true },
          result: null,
        },
        10,
      );
      await harness.sendSession(
        harness.endedSession({
          id: 'freerun-1',
          file: 'bad-lines.yaml',
          scenario: null,
          intent: { disable: [], start_paused: true },
        }),
        12,
      );
      await settle();

      // D6 Bug (b): Preserved scenario MUST NOT be wiped by starting/stopping the FreeRun session!
      expect(page.scenarioChoice()).toBe(scenario);
      expect(commands.draftSnapshot().selection.scenario).toBe(scenario);
      expect(commands.draftSnapshot().selection.freeRun).toBe(true);

      // Toggle FreeRun OFF -> restores scenario, refuses start_paused + scenario with 0 starts while checkbox remains interactive
      freeRunBtn.click();
      TestBed.tick();
      expect(startPausedBox().checked).toBe(true);
      expect(startPausedBox().disabled).toBe(false);
      const conflictCheck = await checkRequest();
      expect(body(conflictCheck)['scenario']).toBe(scenario);
      expect(body(conflictCheck)['start_paused']).toBe(true);
      conflictCheck.flush(response('check-passed'));
      await advance(1);
      await settle();
      expect(commands.draftSnapshot().startRefusal?.code).toBe('start-paused-with-scenario');
      expect(disabled(button(fixture, 'start'))).toBe(true);
      expect(text(fixture, 'blocked')).toContain('止めた状態で始める');
      expect(text(fixture, 'start-paused-scenario-error')).toContain('止めた状態で始める');
      button(fixture, 'start').click();
      harness.http.expectNone('api/run');

      // User explicitly unchecks start-paused -> resolves conflict and unlocks scenario start
      startPausedBox().click();
      TestBed.tick();
      const restoredCheck = await checkRequest();
      expect(body(restoredCheck)['scenario']).toBe(scenario);
      expect(body(restoredCheck)['start_paused']).toBeUndefined();
      restoredCheck.flush(response('check-passed'));
      await advance(1);
      await settle();
      expect(disabled(button(fixture, 'start'))).toBe(false);

      // Toggle FreeRun ON, drop the scenario from reloaded scenarios list, then toggle FreeRun OFF -> refuses (never silent free-run)
      freeRunBtn.click();
      TestBed.tick();
      (await checkRequest()).flush(response('check-passed'));
      await settle();
      const reloaded = commands.draft.reloadScenarios();
      for (const req of harness.http.match((r) => r.url.startsWith('api/scenarios'))) {
        req.flush({
          file: 'bad-lines.yaml',
          directory: 'scenarios',
          found: true,
          scenarios: [],
          truncated: false,
        });
      }
      await reloaded;
      freeRunBtn.click();
      TestBed.tick();
      expect(commands.draftSnapshot().scenarioStatus).toBe('out-of-list');
      expect(disabled(button(fixture, 'start'))).toBe(true);
      expect(text(fixture, 'blocked')).toContain('一覧にありません');
      harness.http.expectNone('api/run');
    });

    it('preserves hex 0x10 key-by-key typing across LaunchDraft cloned overrides', async () => {
      const scenario = harness.scenarioPath();
      const checkParams = (rpm = 40, throttle = 40) =>
        checkWith({
          scenario: {
            file: scenario,
            name: 'typed',
            case: null,
            cases: [],
            steps: 1,
            params: [
              { name: 'throttle', value: throttle, from: 'scenario' },
              { name: 'rpm', value: rpm, from: 'scenario' },
            ],
            param_meta: [
              { name: 'throttle', type: 'integer' },
              { name: 'rpm', type: 'integer' },
            ],
          },
        });
      const fixture = await openWithFiles();
      await passCheck();
      harness.runPage<Page>(fixture).selectScenario(scenario);
      await passCheck(checkParams());

      const throttleInput = element<HTMLInputElement>(fixture, 'param-input-throttle');
      throttleInput.focus();
      throttleInput.select();
      for (const key of '0x10') {
        expect(document.execCommand('insertText', false, key)).toBe(true);
        await settle();
      }
      expect(throttleInput.value).toBe('0x10');
      const hexCheck = await checkRequest();
      expect(body(hexCheck)['params']).toEqual({ throttle: 16 });
      hexCheck.flush(checkParams(40, 16));
      await advance(1);
      await settle();
      expect(body(await harness.startRun(fixture))['params']).toEqual({ throttle: 16 });
    });

    it('preserves 0x draft, focus, start refusal, and sibling invalid field when case check arrives mid-typing, and clears on genuine switch', async () => {
      const scenario = harness.scenarioPath();
      const checkCase = (scCase: string | null, throttle = 40, rpm = 40) =>
        checkWith({
          result: scCase ? 'passed' : 'usage',
          errors: scCase ? 0 : 1,
          scenario: {
            file: scenario,
            name: 'cases',
            case: scCase,
            cases: [
              { name: 'normal', only: null },
              { name: 'fast', only: null },
            ],
            steps: 1,
            params: [
              {
                name: 'throttle',
                value: throttle,
                from: scCase ? (throttle === 55 ? 'case' : 'request') : 'scenario',
              },
              { name: 'rpm', value: rpm, from: 'scenario' },
            ],
            param_meta: [
              { name: 'throttle', type: 'integer' },
              { name: 'rpm', type: 'integer' },
            ],
          },
        });

      const fixture = await openWithFiles();
      await passCheck();
      const page = harness.runPage<
        Page & { selectCase(c: string | null): void; selectFile(f: string): void }
      >(fixture);
      page.selectScenario(scenario);
      await passCheck(checkCase(null));

      // Select case and immediately type 0, x before the case check response arrives
      page.selectCase('normal');
      await settle();
      const input = () => element<HTMLInputElement>(fixture, 'param-input-throttle');
      const rpmInput = () => element<HTMLInputElement>(fixture, 'param-input-rpm');
      input().focus();
      input().select();
      expect(document.execCommand('insertText', false, '0')).toBe(true);
      await settle();
      expect(document.execCommand('insertText', false, 'x')).toBe(true);
      await settle();

      // Also put an invalid draft in a sibling parameter before the interim check arrives
      harness.type(rpmInput(), 'bad');
      input().focus();

      // While parameter drafts are invalid, LaunchDraft MUST NOT send api/check or api/run with stale values
      await advance(500);
      await settle();
      harness.http.expectNone('api/check');

      // Drafts, focus, and Start refusal MUST survive while invalid
      expect(input().value).toBe('0x');
      expect(document.activeElement).toBe(input());
      expect(rpmInput().value).toBe('bad');
      expect(disabled(button(fixture, 'start'))).toBe(true);
      button(fixture, 'start').click();
      harness.http.expectNone('api/run');

      // Finish typing 1, 0 -> '0x10' (16) and fix sibling rpm -> Start sends { throttle: 16, rpm: 88 }
      expect(document.execCommand('insertText', false, '1')).toBe(true);
      await settle();
      expect(document.execCommand('insertText', false, '0')).toBe(true);
      await settle();
      expect(input().value).toBe('0x10');
      harness.type(rpmInput(), '88');
      const finalCheck = await checkRequest();
      expect(body(finalCheck)['params']).toEqual({ throttle: 16, rpm: 88 });
      finalCheck.flush(checkCase('normal', 16, 88));
      await advance(1);
      await settle();
      const runReq = await harness.startRun(fixture);
      expect(body(runReq)['params']).toEqual({ throttle: 16, rpm: 88 });
      runReq.flush(response('run'));
      await harness.sendSession(harness.endedSession(), 10);
      await settle();

      // Genuine case switch clears an invalid draft cleanly
      harness.type(input(), '0x');
      expect(disabled(button(fixture, 'start'))).toBe(true);
      page.selectCase('fast');
      await passCheck(checkCase('fast', 85, 40));
      await advance(1);
      await settle();
      expect(input().value).toBe('85');
      expect(disabled(button(fixture, 'start'))).toBe(false);
    });

    it('preserves sibling invalid parameter input when another parameter is updated', async () => {
      const scenario = harness.scenarioPath();
      const checkParams = (rpm = 40, throttle = 40) =>
        checkWith({
          scenario: {
            file: scenario,
            name: 'typed',
            case: null,
            cases: [],
            steps: 1,
            params: [
              { name: 'throttle', value: throttle, from: 'scenario' },
              { name: 'rpm', value: rpm, from: 'scenario' },
            ],
            param_meta: [
              { name: 'throttle', type: 'integer' },
              { name: 'rpm', type: 'integer' },
            ],
          },
        });
      const fixture = await openWithFiles();
      await passCheck();
      harness.runPage<Page>(fixture).selectScenario(scenario);
      await passCheck(checkParams());

      const throttleInput = element<HTMLInputElement>(fixture, 'param-input-throttle');
      const rpmInput = element<HTMLInputElement>(fixture, 'param-input-rpm');
      harness.type(throttleInput, 'xxx');
      expect(disabled(button(fixture, 'start'))).toBe(true);
      harness.type(rpmInput, '88');
      await advance(500);
      await settle();
      // Zero api/check and api/run while throttle is invalid (never sends stale throttle=40)
      harness.http.expectNone('api/check');
      expect(throttleInput.value).toBe('xxx');
      button(fixture, 'start').click();
      harness.http.expectNone('api/run');

      harness.type(throttleInput, '75');
      await passCheck(checkParams(88, 75));
      expect(body(await harness.startRun(fixture))['params']).toEqual({ rpm: 88, throttle: 75 });
    });

    it('rejects unsafe large integers on untyped numeric/no-default params with 0 check/run sends and recovers cleanly (U07)', async () => {
      const scenario = harness.scenarioPath();
      const checkParams = (count = 1, extra?: number) =>
        checkWith({
          scenario: {
            file: scenario,
            name: 'untyped',
            case: null,
            cases: [],
            steps: 1,
            params: [
              { name: 'count', value: count, from: 'default' },
              ...(extra !== undefined ? [{ name: 'extra', value: extra, from: 'request' }] : []),
            ],
            missing_params: extra === undefined ? ['extra'] : [],
          },
        });
      const fixture = await openWithFiles();
      await passCheck();
      const page = harness.runPage<Page & { recheck(): void }>(fixture);
      page.selectScenario(scenario);
      await passCheck(checkParams());

      const countInput = element<HTMLInputElement>(fixture, 'param-input-count');
      const extraInput = element<HTMLInputElement>(fixture, 'param-input-extra');

      // Type a valid value then immediately an unsafe integer before debounce completes -> 0 check/run requests
      harness.type(countInput, '900719925474099');
      harness.type(countInput, '9007199254740993');
      expect(countInput.getAttribute('aria-invalid')).toBe('true');
      expect(text(fixture, 'param-error-count')).toContain('9007199254740991');
      expect(disabled(button(fixture, 'start'))).toBe(true);
      page.recheck();
      await advance(500);
      await settle();
      harness.http.expectNone('api/check');
      button(fixture, 'start').click();
      harness.http.expectNone('api/run');

      // Also verify untyped parameter with NO default rejects unsafe integer (never string fallback)
      harness.type(extraInput, '-9007199254740993');
      expect(extraInput.getAttribute('aria-invalid')).toBe('true');
      expect(text(fixture, 'param-error-extra')).toContain('9007199254740991');

      // Recover both to safe bounds -> single check & run send exact unrounded values
      harness.type(countInput, '9007199254740991');
      harness.type(extraInput, '-9007199254740991');
      expect(countInput.getAttribute('aria-invalid')).toBe('false');
      expect(extraInput.getAttribute('aria-invalid')).toBe('false');
      const recoveredCheck = await checkRequest();
      expect(body(recoveredCheck)['params']).toEqual({
        count: 9007199254740991,
        extra: -9007199254740991,
      });
      recoveredCheck.flush(checkParams(9007199254740991, -9007199254740991));
      await advance(1);
      await settle();
      expect(body(await harness.startRun(fixture))['params']).toEqual({
        count: 9007199254740991,
        extra: -9007199254740991,
      });
    });

    it('hides stale scenario/case param inputs while check is deferred on scenario or case switch', async () => {
      const scenarioA = harness.scenarioPath(0);
      const scenarioB = harness.scenarioPath(1);
      const checkCase = (scFile: string, scCase: string | null, throttle: number) =>
        checkWith({
          scenario: {
            file: scFile,
            name: 'cases',
            case: scCase,
            cases: [
              { name: 'normal', only: null },
              { name: 'fast', only: null },
            ],
            steps: 1,
            params: [{ name: 'throttle', value: throttle, from: 'case' }],
            param_meta: [{ name: 'throttle', type: 'integer' }],
          },
        });
      const fixture = await openWithFiles();
      await passCheck();
      const page = harness.runPage<Page & { selectCase(c: string | null): void }>(fixture);
      page.selectScenario(scenarioA);
      await passCheck(checkCase(scenarioA, null, 40));
      page.selectCase('normal');
      await passCheck(checkCase(scenarioA, 'normal', 55));

      const running = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
      await harness.sendSession({ ...running, file: 'bad-lines.yaml' }, 10);

      // Switching case while check is deferred hides stale 'normal' params while keeping case selector usable
      page.selectCase('fast');
      await settle();
      expect(element(fixture, 'case-select')).toBeTruthy();
      expect(element(fixture, 'param-input-throttle')).toBeNull();

      // Switching scenario while check is deferred hides both stale case selector and stale params
      page.selectScenario(scenarioB);
      await settle();
      expect(element(fixture, 'case-select')).toBeNull();
      expect(element(fixture, 'param-input-throttle')).toBeNull();

      // After Run ends, scenario B checks cleanly with no leaked params from A
      await harness.sendSession(harness.endedSession(), 12);
      const nextCheck = await checkRequest();
      expect(body(nextCheck)['scenario']).toBe(scenarioB);
      expect(body(nextCheck)['params']).toBeUndefined();
      nextCheck.flush(
        checkWith({
          scenario: {
            file: scenarioB,
            name: 'b',
            case: null,
            cases: [],
            steps: 1,
            params: [{ name: 'target', value: 12, from: 'scenario' }],
            param_meta: [{ name: 'target', type: 'integer' }],
          },
        }),
      );
      await settle();
      expect(element<HTMLInputElement>(fixture, 'param-input-target').value).toBe('12');
    });

    it('keeps invalid stop-at-ms and record-after-fail-ms text aligned with validation across route remounts', async () => {
      const scenario = harness.scenarioPath();
      const fixture = await openWithFiles();
      await passCheck();
      harness.runPage<Page>(fixture).selectScenario(scenario);
      await passCheck();

      harness.type(element(fixture, 'stop-at-ms'), 'bad', true);
      harness.type(element(fixture, 'record-after-fail-ms'), 'oops', true);
      expect(disabled(button(fixture, 'start'))).toBe(true);

      // Simulate navigating away (/run -> /variables) and returning (/variables -> /run)
      fixture.destroy();
      const remounted = harness.createFixture();
      await advance(1);
      await settle();

      const stopInput = element<HTMLInputElement>(remounted, 'stop-at-ms');
      const tailInput = element<HTMLInputElement>(remounted, 'record-after-fail-ms');
      expect(stopInput.value).toBe('bad');
      expect(tailInput.value).toBe('oops');
      expect(disabled(button(remounted, 'start'))).toBe(true);

      harness.type(stopInput, '400');
      harness.type(tailInput, '50');
      await passCheck();
      const started = body(await harness.startRun(remounted));
      expect(started['stop_at_ms']).toBe(400);
      expect(started['record_after_fail_ms']).toBe(50);
    });

    it('preserves invalid scenario param drafts across refresh-lists, route remount, and FreeRun toggle without leaking stale valid overrides (U07)', async () => {
      const scenario = harness.scenarioPath();
      const scenarioCheck = (countValue: number, from: string) =>
        checkWith({
          scenario: {
            file: scenario,
            name: 'fails',
            case: null,
            cases: [],
            steps: 1,
            params: [{ name: 'count', value: countValue, from }],
            param_meta: [{ name: 'count', type: 'integer' }],
          },
        });

      const fixture = await openWithFiles();
      const commands = TestBed.inject(RunCommands);
      await passCheck();

      harness.runPage<Page>(fixture).selectScenario(scenario);
      (await checkRequest()).flush(scenarioCheck(10, 'default'));
      await settle();

      // Enter valid 20 and let check pass so LaunchDraft holds { count: 20 }
      type(element<HTMLInputElement>(fixture, 'param-input-count'), '20');
      const validReq = await checkRequest();
      expect(body(validReq)['params']).toEqual({ count: 20 });
      validReq.flush(scenarioCheck(20, 'request'));
      await settle();
      expect(disabled(button(fixture, 'start'))).toBe(false);

      // Now type unsafe integer 9007199254740993 -> paramInvalid: true, Start disabled, 0 checks
      type(element<HTMLInputElement>(fixture, 'param-input-count'), '9007199254740993');
      expect(commands.draft.get().validation.paramInvalid).toBe(true);
      expect(commands.draft.get().checkRequest).toBeNull();
      expect(disabled(button(fixture, 'start'))).toBe(true);

      // 3A: Click refresh-lists ("一覧を更新") -> scenariosState cycles through loading -> remounts ScenarioParamsPanel
      button(fixture, 'refresh-lists').click();
      await settle();
      harness.http.expectOne('api/configs').flush(response('configs'));
      await settle();
      const scenReqs = harness.http.match((r) => r.url.startsWith('api/scenarios'));
      expect(scenReqs.length).toBeGreaterThan(0);
      for (const req of scenReqs) {
        if (!req.cancelled) req.flush(response('scenarios'));
      }
      await advance(500);
      await settle();
      expect(harness.http.match('api/check')).toHaveLength(0);
      expect(commands.draft.get().validation.paramInvalid).toBe(true);
      expect(disabled(button(fixture, 'start'))).toBe(true);
      expect(element<HTMLInputElement>(fixture, 'param-input-count').value).toBe(
        '9007199254740993',
      );
      expect(element(fixture, 'param-error-count')).toBeTruthy();

      // 3B: Route remount (/run -> other route -> /run) preserves invalid draft and blocks check/start
      fixture.destroy();
      const remounted = harness.createFixture();
      await advance(500);
      await settle();
      expect(harness.http.match('api/check')).toHaveLength(0);
      expect(commands.draft.get().validation.paramInvalid).toBe(true);
      expect(disabled(button(remounted, 'start'))).toBe(true);
      expect(element<HTMLInputElement>(remounted, 'param-input-count').value).toBe(
        '9007199254740993',
      );
      expect(element(remounted, 'param-error-count')).toBeTruthy();

      // 3C: FreeRun ON (FreeRun auto-check completes with scenario: null) -> FreeRun OFF
      commands.draft.setFreeRun(true);
      const freeReq = await checkRequest();
      expect(body(freeReq)['scenario']).toBeUndefined();
      freeReq.flush(checkWith({ scenario: null }));
      await settle();

      commands.draft.setFreeRun(false);
      await advance(500);
      await settle();
      expect(harness.http.match('api/check')).toHaveLength(0);
      expect(commands.draft.get().validation.paramInvalid).toBe(true);
      expect(disabled(button(remounted, 'start'))).toBe(true);
      expect(element<HTMLInputElement>(remounted, 'param-input-count').value).toBe(
        '9007199254740993',
      );
      expect(element(remounted, 'param-error-count')).toBeTruthy();

      // Recovery: fixing draft to valid 42 checks and starts with { count: 42 } (never stale 20)
      type(element<HTMLInputElement>(remounted, 'param-input-count'), '42');
      const recoveredReq = await checkRequest();
      expect(body(recoveredReq)['params']).toEqual({ count: 42 });
      recoveredReq.flush(scenarioCheck(42, 'request'));
      await settle();
      expect(disabled(button(remounted, 'start'))).toBe(false);

      // Switching scenario clears param drafts and paramInvalid synchronously
      type(element<HTMLInputElement>(remounted, 'param-input-count'), '9007199254740993');
      expect(commands.draft.get().validation.paramInvalid).toBe(true);
      expect(commands.paramDrafts()).toEqual({ count: '9007199254740993' });
      harness.runPage<Page>(remounted).selectScenario(null);
      expect(commands.paramDrafts()).toEqual({});
      expect(commands.draft.get().validation.paramInvalid).toBe(false);
    });

    it('keeps parameter panel mounted and recoverable on invalid edit and FreeRun toggle when config supplies a default case (U07)', async () => {
      const scenario = harness.scenarioPath();
      const defaultCaseCheck = (countValue: number, from: string) =>
        checkWith({
          scenario: {
            file: scenario,
            name: 'fails',
            case: 'fast',
            cases: [
              { name: 'fast', only: null },
              { name: 'slow', only: null },
            ],
            steps: 1,
            params: [{ name: 'count', value: countValue, from }],
            param_meta: [{ name: 'count', type: 'integer' }],
          },
        });

      const fixture = await openWithFiles();
      const commands = TestBed.inject(RunCommands);
      await passCheck();

      // Select scenario without picking an explicit case (selection.case === null, check.scenario.case === 'fast')
      harness.runPage<Page>(fixture).selectScenario(scenario);
      (await checkRequest()).flush(defaultCaseCheck(10, 'scenario'));
      await settle();
      expect(commands.draft.get().selection.case).toBeNull();
      expect(element<HTMLInputElement>(fixture, 'param-input-count').value).toBe('10');

      // Typing an unsafe integer must NOT unmount the parameter panel or deadlock paramInvalid
      type(element<HTMLInputElement>(fixture, 'param-input-count'), '9007199254740993');
      expect(commands.draft.get().validation.paramInvalid).toBe(true);
      expect(commands.draft.get().checkRequest).toBeNull();
      expect(element(fixture, 'scenario-params-panel')).toBeTruthy();
      expect(element<HTMLInputElement>(fixture, 'param-input-count').value).toBe(
        '9007199254740993',
      );
      expect(element(fixture, 'param-error-count')).toBeTruthy();
      expect(disabled(button(fixture, 'start'))).toBe(true);

      // Toggling FreeRun ON (with FreeRun check completing) -> OFF keeps the panel rendered and blocked
      commands.draft.setFreeRun(true);
      const freeReq = await checkRequest();
      expect(body(freeReq)['scenario']).toBeUndefined();
      freeReq.flush(checkWith({ scenario: null }));
      await settle();

      commands.draft.setFreeRun(false);
      await advance(500);
      await settle();
      expect(harness.http.match('api/check')).toHaveLength(0);
      expect(commands.draft.get().validation.paramInvalid).toBe(true);
      expect(element(fixture, 'scenario-params-panel')).toBeTruthy();
      expect(element<HTMLInputElement>(fixture, 'param-input-count').value).toBe(
        '9007199254740993',
      );
      expect(element(fixture, 'param-error-count')).toBeTruthy();
      expect(disabled(button(fixture, 'start'))).toBe(true);

      // Recovering to valid integer re-enables auto-check and Start cleanly
      type(element<HTMLInputElement>(fixture, 'param-input-count'), '25');
      const recovered = await checkRequest();
      expect(body(recovered)['params']).toEqual({ count: 25 });
      recovered.flush(defaultCaseCheck(25, 'request'));
      await settle();
      expect(commands.draft.get().validation.paramInvalid).toBe(false);
      expect(disabled(button(fixture, 'start'))).toBe(false);
    });

    it('clears paramInvalid and resumes auto-check when draft.update({ params }) is called externally while RunPage is unmounted (U07)', async () => {
      const scenario = harness.scenarioPath();
      const scenarioCheck = (countValue: number, from: string) =>
        checkWith({
          scenario: {
            file: scenario,
            name: 'fails',
            case: null,
            cases: [],
            steps: 1,
            params: [{ name: 'count', value: countValue, from }],
            param_meta: [{ name: 'count', type: 'integer' }],
          },
        });

      const fixture = await openWithFiles();
      const commands = TestBed.inject(RunCommands);
      await passCheck();

      harness.runPage<Page>(fixture).selectScenario(scenario);
      (await checkRequest()).flush(scenarioCheck(10, 'default'));
      await settle();

      type(element<HTMLInputElement>(fixture, 'param-input-count'), '20');
      const validReq = await checkRequest();
      validReq.flush(scenarioCheck(20, 'request'));
      await settle();

      type(element<HTMLInputElement>(fixture, 'param-input-count'), '9007199254740993');
      expect(commands.draft.get().validation.paramInvalid).toBe(true);
      expect(commands.paramDrafts()).toEqual({ count: '9007199254740993' });

      // Unmount RunPage (e.g. navigated to /design or /variables), then update params externally
      fixture.destroy();
      commands.draft.update({ params: { count: 40 } });

      expect(commands.paramDrafts()).toEqual({});
      expect(commands.draft.get().validation.paramInvalid).toBe(false);
      expect(commands.draft.get().checkRequest).not.toBeNull();

      const externalReq = await checkRequest();
      expect(body(externalReq)['params']).toEqual({ count: 40 });
      externalReq.flush(scenarioCheck(40, 'request'));
      await settle();
      expect(commands.draft.get().startRefusal).toBeNull();
      expect(commands.draft.get().canStart).toBe(true);
    });

    it('restores carried preferred speed without sending POST /api/time when WS is active before RunPage mounts', async () => {
      sessionStorage.setItem(
        'vehicle-sil-gui-carry',
        JSON.stringify({
          run: {
            session: null,
            chosen: 'bad-lines.yaml',
            file: 'bad-lines.yaml',
            disable: [],
            speed: 5,
            logSource: '',
          },
        }),
      );
      TestBed.inject(SimulationTime);
      const commands = TestBed.inject(RunCommands);
      const wsMessages = server('ws-time');
      const untilTime = wsMessages.slice(
        0,
        wsMessages.findIndex((m) => (m as { event?: { event?: string } }).event?.event === 'time') +
          1,
      );
      TestBed.tick();
      harness.http.expectOne('api/app').flush(response('app'));
      harness.http.expectOne('api/configs').flush(response('configs'));
      harness.fake.last().open();
      await harness.feed(untilTime);

      // Mount RunPage AFTER WebSocket already delivered active Run at 1x
      harness.createFixture();
      await settle();
      expect(commands.status().run).toBe('paused');
      expect(commands.speedView().preferred).toBe('max');
      expect(harness.http.match('api/time')).toHaveLength(0);
    });
  });
});
