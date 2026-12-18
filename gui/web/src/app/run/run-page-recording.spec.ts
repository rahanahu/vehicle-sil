import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client/low';
import { BehaviorSubject } from 'rxjs';
import { LanguageChoice, PAGE_RELOAD } from '../core/i18n/language-choice';
import { RunCommands } from '../core/session/run-commands';
import { readRunChoices } from './run-page';
import { useRunPageHarness } from './run-page-test-harness';

interface Page {
  selectFile(f: string): void;
  selectScenario(s: string | null): void;
}

describe('RunPage: recording options', () => {
  const harness = useRunPageHarness();
  const {
    response,
    server,
    text,
    element,
    type,
    body,
    advance,
    settle,
    checkRequest,
    passCheck,
    startRun,
    openWithFiles,
  } = harness;

  const signal = (name: string, kind: string, causality: string, unit: string) => ({
    name,
    type: kind,
    causality,
    unit,
    min: null,
    max: null,
    builtin: false,
  });
  /** 変数のある参加者を並べた、通った照合の応答。 */
  const checkWith = (...participants: [name: string, step_ms: number, variables: object[]][]) => {
    const base = response('check-passed') as { check: object };
    return {
      ...base,
      check: {
        ...base.check,
        participants: participants.map(([name, step_ms, variables]) => ({
          name,
          enabled: true,
          manual: false,
          required: true,
          status: 'described',
          step_ms,
          variables,
        })),
      },
    };
  };
  const checkWithVars = () =>
    checkWith(
      [
        'Engine',
        10,
        [
          signal('engine.demand', 'real', 'input', '%'),
          signal('engine.mode', 'enum', 'parameter', ''),
        ],
      ],
      ['Dashboard', 5, [signal('dashboard.speed', 'integer', 'output', 'rpm')]],
    );

  /** 言語を切り替えて画面を開き直し、終わったセッションを持つ hello で照合の要求まで進める。 */
  const reopenAfterLanguageSwitch = async (
    fixture: { destroy(): void },
    app: object,
    session: Record<string, unknown>,
  ) => {
    const lang = TestBed.inject(LanguageChoice);
    (lang as unknown as { reload: () => void }).reload = vi.fn();
    lang.choose('en');
    fixture.destroy();
    await harness.reconfigure([{ provide: PAGE_RELOAD, useValue: vi.fn() }]);
    const reloaded = await openWithFiles({
      app,
      ws: [
        { ...(server('ws-pass')[0] as Record<string, unknown>), session },
        { type: 'synced', stream_seq: 1, run_id: session['id'], last_seq: 1 },
      ],
    });
    return { reloaded, check: await checkRequest() };
  };

  it('shows Recorded signals on manual and scenario runs, resets on file switch via LaunchDraft, and preserves cleared record across language switch', async () => {
    const scenario = harness.scenarioPath();
    const fixture = await openWithFiles();
    const commands = TestBed.inject(RunCommands);
    const initialCheck = await checkRequest();
    expect(body(initialCheck)['record']).toBeUndefined();
    initialCheck.flush(checkWithVars());
    await settle();
    expect(element(fixture, 'record-signals')).not.toBeNull();

    const page = harness.runPage<Page>(fixture);
    page.selectScenario(scenario);
    await passCheck(checkWithVars());
    const details = element<HTMLDetailsElement>(fixture, 'record-signals');
    expect(details.open).toBe(false);
    expect(element(fixture, 'record-signals-count')).toBeNull();

    // Open disclosure, type into filter & custom drafts, and pick Dashboard.dashboard.speed
    details.open = true;
    TestBed.tick();
    type(element(fixture, 'record-signal-filter'), 'dashboard');
    type(element(fixture, 'record-signal-custom'), 'Engine.draft');
    element(
      fixture,
      'record-signal-option-Dashboard.dashboard.speed',
      'input[type="checkbox"]',
    ).click();
    TestBed.tick();
    expect(text(fixture, 'record-signals-count')).toContain('1');
    expect(commands.draftSnapshot().checkRequest?.intent.record).toEqual([
      'Dashboard.dashboard.speed',
    ]);

    const recCheck = await checkRequest();
    expect(recCheck.request.body).toMatchObject({
      scenario,
      record: ['Dashboard.dashboard.speed'],
    });
    recCheck.flush(checkWithVars());
    const runReq = await startRun(fixture);
    expect(runReq.request.body).toMatchObject({ scenario, record: ['Dashboard.dashboard.speed'] });
    runReq.flush(response('run'));
    // Return server to idle so LaunchDraft auto-check runs immediately rather than deferring (D7)
    await harness.sendSession(harness.endedSession({ id: '91', scenario }), 30);

    // Switching back to manual keeps selector visible and preserves selected record signals
    page.selectScenario(null);
    TestBed.tick();
    expect(element(fixture, 'record-signals')).not.toBeNull();
    expect(commands.draftSnapshot().checkRequest?.intent.record).toEqual([
      'Dashboard.dashboard.speed',
    ]);
    const manualCheck = await checkRequest();
    expect(manualCheck.request.body).toMatchObject({ record: ['Dashboard.dashboard.speed'] });
    manualCheck.flush(checkWithVars());
    await settle();

    // Switching config file atomically resets record (FILE_SCOPED_FIELDS) and local RecordSignals inputs
    page.selectScenario(scenario);
    await passCheck(checkWithVars());
    element<HTMLDetailsElement>(fixture, 'record-signals').open = true;
    TestBed.tick();
    type(element(fixture, 'record-signal-filter'), 'speed');
    type(element(fixture, 'record-signal-custom'), 'Engine.custom');
    page.selectFile(harness.configPath(1));
    await passCheck(checkWithVars());
    expect(commands.draftSnapshot().selection.record).toEqual([]);
    page.selectScenario(scenario);
    await passCheck(checkWithVars());
    element<HTMLDetailsElement>(fixture, 'record-signals').open = true;
    TestBed.tick();
    expect(element<HTMLInputElement>(fixture, 'record-signal-filter').value).toBe('');
    expect(element<HTMLInputElement>(fixture, 'record-signal-custom').value).toBe('');
    page.selectFile('bad-lines.yaml');
    await passCheck(checkWithVars());

    // Incoming ended session with intent.record does NOT overwrite user's LaunchDraft
    const ended = harness.endedSession({
      id: '77',
      intent: { disable: [], manual: [], scenario, record: ['Engine.engine.mode'], speed: 1 },
    });
    await harness.sendSession(ended, 40);
    expect(commands.draftSnapshot().selection.record).toEqual([]);

    // JA -> EN language switch carryover preserves cleared record even on ended session with intent.record
    const { reloaded, check } = await reopenAfterLanguageSwitch(fixture, response('app'), ended);
    expect(body(check)['record']).toBeUndefined();
    check.flush(checkWithVars());
    await settle();
    expect(element(reloaded, 'record-signals-count')).toBeNull();
  });

  it('shows Record after failure input only with a scenario, validates 1..600000, strips in FreeRun, and preserves across language switch', async () => {
    const scenario = harness.scenarioPath();
    const app = harness.appWith('record-after-fail');
    const fixture = await openWithFiles({ app });
    const commands = TestBed.inject(RunCommands);
    const initialCheck = await checkRequest();
    expect(body(initialCheck)['record_after_fail_ms']).toBeUndefined();
    initialCheck.flush(response('check-passed'));
    await settle();
    expect(element(fixture, 'record-after-fail-ms')).toBeNull();

    const page = harness.runPage<Page>(fixture);
    page.selectScenario(scenario);
    await passCheck();
    const tailInput = () => element<HTMLInputElement>(fixture, 'record-after-fail-ms');
    expect(tailInput()).not.toBeNull();
    expect(tailInput().value).toBe('');

    // Reject 0 and > 600000
    type(tailInput(), '0', true);
    expect(text(fixture, 'blocked')).toContain('失敗後の追加記録は 1 から 600000 までの整数');
    type(tailInput(), '600001');
    expect(text(fixture, 'blocked')).toContain('失敗後の追加記録は 1 から 600000 までの整数');

    // Valid value 300 is forwarded in check, LaunchDraft, and run
    type(tailInput(), '300');
    expect(commands.draftSnapshot().checkRequest?.intent.record_after_fail_ms).toBe(300);
    const tailCheck = await checkRequest();
    expect(tailCheck.request.body).toMatchObject({ scenario, record_after_fail_ms: 300 });
    tailCheck.flush(response('check-passed'));
    await advance(1);
    await settle();
    expect(text(fixture, 'blocked')).toBe('');
    const runReq = await startRun(fixture);
    expect(runReq.request.body).toMatchObject({ scenario, record_after_fail_ms: 300 });
    runReq.flush(response('run'));
    await harness.sendSession(harness.endedSession({ id: '92', scenario }), 30);

    // Clearing the field omits record_after_fail_ms and persists empty across JA -> EN language switch
    type(tailInput(), '');
    expect(commands.draftSnapshot().checkRequest?.intent.record_after_fail_ms).toBeUndefined();
    const clearedCheck = await checkRequest();
    expect(body(clearedCheck)['record_after_fail_ms']).toBeUndefined();
    clearedCheck.flush(response('check-passed'));
    await settle();

    const ended = harness.endedSession({
      id: '88',
      intent: { disable: [], manual: [], scenario, record_after_fail_ms: 300, speed: 1 },
    });
    const { reloaded, check } = await reopenAfterLanguageSwitch(fixture, app, ended);
    expect(body(check)['record_after_fail_ms']).toBeUndefined();
    check.flush(response('check-passed'));
    await settle();
    expect(element<HTMLInputElement>(reloaded, 'record-after-fail-ms').value).toBe('');
  });

  it('clears invalid record-after-fail-ms raw text on scenario switch and syncs external draft updates', async () => {
    const scenario = harness.scenarioPath();
    const app = harness.appWith('record-after-fail');
    const fixture = await openWithFiles({ app });
    const commands = TestBed.inject(RunCommands);
    const page = harness.runPage<{ selectScenario: (s: string | null) => void }>(fixture);
    const tailInput = () => element<HTMLInputElement>(fixture, 'record-after-fail-ms');

    (await checkRequest()).flush(response('check-passed'));
    await settle();

    page.selectScenario(scenario);
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    // Enter invalid text -> Start blocked
    type(tailInput(), 'abc', true);
    expect(commands.draftSnapshot().validation.recordAfterFailInvalid).toBe(true);
    expect(text(fixture, 'blocked')).toContain('失敗後の追加記録は 1 から 600000 までの整数');

    // Switching back to manual / another scenario clears recordAfterFailInvalid in LaunchDraft -> raw input syncs to ''
    page.selectScenario(null);
    TestBed.tick();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    page.selectScenario(scenario);
    TestBed.tick();
    (await checkRequest()).flush(response('check-passed'));
    await settle();
    expect(tailInput().value).toBe('');
    expect(commands.draftSnapshot().validation.recordAfterFailInvalid).toBe(false);
    expect(text(fixture, 'blocked')).toBe('');

    // External draft.update({ record_after_fail_ms }) syncs the visible input text
    commands.draft.update({ record_after_fail_ms: 450 });
    TestBed.tick();
    expect(tailInput().value).toBe('450');
    (await checkRequest()).flush(response('check-passed'));
    await settle();
  });

  it('shows Recorded signals on manual runs when manual-timeline is advertised, keeps record-after-fail scenario-only, and renders the manual timeline card', async () => {
    const app = harness.appWith('record-signals', 'record-after-fail', 'manual-timeline');
    const engineSpeed = checkWith([
      'Engine',
      10,
      [signal('engine.speed', 'integer', 'output', 'rpm')],
    ]);
    const fixture = await openWithFiles({ app });
    const commands = TestBed.inject(RunCommands);
    (await checkRequest()).flush(engineSpeed);
    await settle();

    const details = element<HTMLDetailsElement>(fixture, 'record-signals');
    expect(details).not.toBeNull();
    expect(element(fixture, 'record-after-fail-ms')).toBeNull();
    details.open = true;
    TestBed.tick();
    element(fixture, 'record-signal-option-Engine.engine.speed', 'input[type="checkbox"]').click();
    TestBed.tick();
    expect(commands.draftSnapshot().checkRequest?.intent.record).toEqual(['Engine.engine.speed']);

    const manualRecCheck = await checkRequest();
    expect(body(manualRecCheck)['scenario']).toBeUndefined();
    expect(manualRecCheck.request.body).toMatchObject({ record: ['Engine.engine.speed'] });
    manualRecCheck.flush(engineSpeed);
    const runReq = await startRun(fixture);
    expect(body(runReq)['scenario']).toBeUndefined();
    expect(runReq.request.body).toMatchObject({ record: ['Engine.engine.speed'] });
    runReq.flush(response('run'));

    // Ended manual session with top-level timeline_url mounts the full-width manual timeline card
    await harness.sendSession(
      harness.endedSession({
        id: 'manual-99',
        scenario: null,
        timeline_url: 'api/timeline/manual-99',
        intent: { disable: [], manual: [], record: ['Engine.engine.speed'] },
      }),
      50,
    );
    await settle();
    expect(element(fixture, 'scenario-card')).toBeNull();
    const manualCard = element(fixture, 'manual-timeline-card');
    expect(manualCard).not.toBeNull();
    const link = element<HTMLAnchorElement>(fixture, 'manual-timeline-link');
    expect(link.getAttribute('href')).toContain('%2Fapi%2Ftimeline%2Fmanual-99');
    expect(manualCard.querySelector('app-timeline-view')).not.toBeNull();
  });

  it.each([
    {
      what: 'virtual-time ECU events',
      testId: 'record-events',
      field: 'record_events',
      carried: 'recordEvents',
    },
    {
      what: 'virtual-time CAN frames',
      testId: 'record-can',
      field: 'record_can',
      carried: 'recordCan',
    },
  ] as const)(
    'shows the Record $what checkbox on manual and scenario runs, sends $field, preserves independent setting across file switch, and preserves unchecking across language switch',
    async ({ testId, field, carried }) => {
      const scenario = harness.scenarioPath();
      const fixture = await openWithFiles();
      const commands = TestBed.inject(RunCommands);
      const checkbox = () => element<HTMLInputElement>(fixture, testId, 'input[type="checkbox"]');
      const initCheck = await checkRequest();
      expect(body(initCheck)[field]).toBeUndefined();
      initCheck.flush(response('check-passed'));
      await settle();
      expect(element(fixture, testId)).not.toBeNull();

      const page = harness.runPage<Page>(fixture);
      page.selectScenario(scenario);
      const scenCheck = await checkRequest();
      expect(body(scenCheck)[field]).toBeUndefined();
      scenCheck.flush(response('check-passed'));
      await settle();
      expect(checkbox().checked).toBe(false);

      // Enable checkbox -> sends the field on api/check, LaunchDraft, and api/run
      checkbox().click();
      TestBed.tick();
      expect(commands.draftSnapshot().checkRequest?.intent[field]).toBe(true);
      const enabledCheck = await checkRequest();
      expect(enabledCheck.request.body).toMatchObject({ [field]: true });
      enabledCheck.flush(response('check-passed'));
      const runReq = await startRun(fixture);
      expect(runReq.request.body).toMatchObject({ [field]: true });
      runReq.flush(response('run'));
      await harness.sendSession(harness.endedSession({ id: '93', scenario }), 30);

      // Switching config file preserves independent recording toggle (LaunchDraft contract)
      page.selectFile(harness.configPath(1));
      const otherCheck = await checkRequest();
      expect(otherCheck.request.body).toMatchObject({ [field]: true });
      otherCheck.flush(response('check-passed'));
      await settle();
      expect(checkbox().checked).toBe(true);

      // Unchecking clears the field and persists false across language switch via language.keep('run', ...)
      checkbox().click();
      TestBed.tick();
      expect(commands.draftSnapshot().checkRequest?.intent[field]).toBeUndefined();
      const uncheckedCheck = await checkRequest();
      expect(body(uncheckedCheck)[field]).toBeUndefined();
      uncheckedCheck.flush(response('check-passed'));
      await settle();

      const lang = TestBed.inject(LanguageChoice);
      (lang as unknown as { reload: () => void }).reload = vi.fn();
      lang.choose('en');
      const kept = JSON.parse(sessionStorage.getItem('vehicle-sil-gui-carry') ?? '{}') as Record<
        string,
        unknown
      >;
      expect(readRunChoices(kept['run'])?.[carried]).toBe(false);
    },
  );

  it('shows accurate CAN chip text when live CAN is off due to no-can-networks or unsupported (B4)', async () => {
    const fixture = await openWithFiles();
    await passCheck();
    const base = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    const emptyDrops = { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} };
    for (const [i, [reason, label]] of [
      ['no-can-networks', 'CAN ネットワークなし'],
      ['unsupported', 'ライブ CAN 非対応'],
    ].entries()) {
      await harness.sendSession(
        {
          ...base,
          id: `can-off-${reason}`,
          file: 'bad-lines.yaml',
          state: 'running',
          intent: { disable: [], manual: [], record_can: true },
          can: {
            state: 'off',
            reason,
            networks: [],
            total_frames: 0,
            kept_frames: 0,
            oldest_seq: null,
            latest_seq: 0,
            dropped: emptyDrops,
          },
        },
        70 + 2 * i,
      );
      await settle();
      expect(text(fixture, 'run-can-count')).toBe(label);
    }
  });

  describe('opened from the /can CTA with ?recordCan=1', () => {
    const routeWithRecordCanQuery = async () => {
      const queryMap = convertToParamMap({ recordCan: '1' });
      const navigateSpy = vi.fn().mockResolvedValue(true);
      await harness.reconfigure([
        {
          provide: ActivatedRoute,
          useValue: {
            queryParamMap: new BehaviorSubject(queryMap).asObservable(),
            fragment: new BehaviorSubject<string | null>(null).asObservable(),
            snapshot: { queryParamMap: queryMap },
          },
        },
        { provide: Router, useValue: { navigate: navigateSpy } },
      ]);
      return navigateSpy;
    };
    const expectEnabledAndCleared = (
      fixture: Parameters<typeof element>[0],
      navigateSpy: ReturnType<typeof vi.fn>,
    ) => {
      const commands = TestBed.inject(RunCommands);
      expect(element<HTMLDetailsElement>(fixture, 'advanced-options').open).toBe(true);
      expect(
        element<HTMLInputElement>(fixture, 'record-can', 'input[type="checkbox"]').checked,
      ).toBe(true);
      expect(commands.draftSnapshot().checkRequest?.intent.record_can).toBe(true);
      expect(navigateSpy).toHaveBeenCalledWith(
        [],
        expect.objectContaining({
          queryParams: { recordCan: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        }),
      );
    };

    it('enables Record virtual-time CAN frames, expands Advanced options, and clears ?recordCan=1', async () => {
      const navigateSpy = await routeWithRecordCanQuery();
      const fixture = await openWithFiles();
      const checkReq = await checkRequest();
      expect(checkReq.request.body).toMatchObject({ record_can: true });
      checkReq.flush(response('check-passed'));
      await settle();
      expectEnabledAndCleared(fixture, navigateSpy);

      // Unchecking after auto-enable stays unchecked.
      const checkbox = element<HTMLInputElement>(fixture, 'record-can', 'input[type="checkbox"]');
      checkbox.click();
      TestBed.tick();
      const uncheckedReq = await checkRequest();
      expect(body(uncheckedReq)['record_can']).toBeUndefined();
      uncheckedReq.flush(response('check-passed'));
      await settle();
      expect(checkbox.checked).toBe(false);
    });

    it('stays enabled even when api/configs finishes before a delayed WS hello with an ended record_can=false session', async () => {
      const navigateSpy = await routeWithRecordCanQuery();
      const fixture = harness.createFixture();
      TestBed.tick();
      harness.http.expectOne('api/app').flush(response('app'));
      harness.http.expectOne('api/configs').flush(response('configs'));
      await settle();
      expect(navigateSpy).not.toHaveBeenCalled();

      harness.fake.last().open();
      harness.fake.last().send({
        ...(server('ws-pass')[0] as Record<string, unknown>),
        session: harness.endedSession({
          id: 'ended-no-can-1',
          intent: { disable: [], manual: [], record_can: false },
        }),
      });
      harness.fake
        .last()
        .send({ type: 'synced', stream_seq: 2, run_id: 'ended-no-can-1', last_seq: 1 });
      await advance(BATCH_MS);
      TestBed.tick();
      const checkReq = await checkRequest();
      expect(checkReq.request.body).toMatchObject({ record_can: true });
      checkReq.flush(response('check-passed'));
      await settle();
      expectEnabledAndCleared(fixture, navigateSpy);
    });
  });
});
