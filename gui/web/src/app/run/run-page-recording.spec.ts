import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client';
import { pageIntent } from '@vehicle-sil/gui-client/elements';
import { FakeWebSockets, protocolExamples } from '@vehicle-sil/gui-client/testing';
import { BehaviorSubject } from 'rxjs';
import { LanguageChoice, PAGE_RELOAD } from '../core/i18n/language-choice';
import { readRunChoices } from './run-page';
import { createRunPageHarness } from './run-page-test-harness';

describe('RunPage: recording options', () => {
  const harness = createRunPageHarness(() => new FakeWebSockets(), {
    useFakeTimers: () => vi.useFakeTimers(),
    useRealTimers: () => vi.useRealTimers(),
    advanceTimersByTimeAsync: (ms) => vi.advanceTimersByTimeAsync(ms),
  });
  const { response, server, text, button, advance, settle, checkRequest } = harness;

  beforeAll(async () => {
    harness.setExamples(await protocolExamples());
  });

  beforeEach(async () => {
    await harness.setup();
  });

  afterEach(() => {
    harness.teardown();
  });

  it('shows Recorded signals on manual and scenario runs, resets drafts on file switch, and preserves cleared record across language switch', async () => {
    const checkWithVars = () => {
      const base = response('check-passed') as {
        check: { participants: Record<string, unknown>[] };
      };
      return {
        ...base,
        check: {
          ...base.check,
          participants: [
            {
              name: 'Engine',
              enabled: true,
              manual: false,
              required: true,
              status: 'described',
              step_ms: 10,
              variables: [
                {
                  name: 'engine.demand',
                  type: 'real',
                  causality: 'input',
                  unit: '%',
                  min: 0,
                  max: 100,
                  builtin: false,
                },
                {
                  name: 'engine.mode',
                  type: 'enum',
                  causality: 'parameter',
                  unit: '',
                  min: null,
                  max: null,
                  builtin: false,
                },
              ],
            },
            {
              name: 'Dashboard',
              enabled: true,
              manual: false,
              required: true,
              status: 'described',
              step_ms: 5,
              variables: [
                {
                  name: 'dashboard.speed',
                  type: 'integer',
                  causality: 'output',
                  unit: 'rpm',
                  min: null,
                  max: null,
                  builtin: false,
                },
              ],
            },
          ],
        },
      };
    };

    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    const secondFile = (response('configs') as { files: { path: string }[] }).files[1]?.path;

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();
    const initialCheck = await checkRequest();
    expect((initialCheck.request.body as Record<string, unknown>)['record']).toBeUndefined();
    initialCheck.flush(checkWithVars());
    await settle();

    const host = fixture.nativeElement as HTMLElement;
    // Available for manual runs too (closed and empty by default)
    expect(host.querySelector('[data-testid="record-signals"]')).not.toBeNull();

    const page = harness.runPage<{
      selectFile(f: string): void;
      selectScenario(s: string | null): void;
    }>(fixture);
    page.selectScenario(firstScenario);
    TestBed.tick();
    (await checkRequest()).flush(checkWithVars());
    await settle();

    const details = host.querySelector<HTMLDetailsElement>('[data-testid="record-signals"]');
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);
    expect(host.querySelector('[data-testid="record-signals-count"]')).toBeNull();

    // Open disclosure, type into filter & custom drafts, and pick Dashboard.dashboard.speed
    details!.open = true;
    TestBed.tick();
    const filterInput = host.querySelector<HTMLInputElement>(
      '[data-testid="record-signal-filter"]',
    )!;
    filterInput.value = 'dashboard';
    filterInput.dispatchEvent(new Event('input'));
    const customInput = host.querySelector<HTMLInputElement>(
      '[data-testid="record-signal-custom"]',
    )!;
    customInput.value = 'Engine.draft';
    customInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    const opt = host.querySelector<HTMLInputElement>(
      '[data-testid="record-signal-option-Dashboard.dashboard.speed"] input[type="checkbox"]',
    )!;
    opt.click();
    TestBed.tick();
    expect(host.querySelector('[data-testid="record-signals-count"]')?.textContent).toContain('1');
    expect(pageIntent.get().record).toEqual(['Dashboard.dashboard.speed']);

    const recCheck = await checkRequest();
    expect(recCheck.request.body).toMatchObject({
      scenario: firstScenario,
      record: ['Dashboard.dashboard.speed'],
    });
    recCheck.flush(checkWithVars());
    await advance(1);
    await settle();

    button(fixture, 'start').click();
    const runReq = harness.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({
      scenario: firstScenario,
      record: ['Dashboard.dashboard.speed'],
    });
    runReq.flush(response('run'));

    // Switching back to manual keeps selector visible and preserves selected record signals
    page.selectScenario(null);
    TestBed.tick();
    expect(host.querySelector('[data-testid="record-signals"]')).not.toBeNull();
    expect(pageIntent.get().record).toEqual(['Dashboard.dashboard.speed']);
    const manualCheck = await checkRequest();
    expect(manualCheck.request.body).toMatchObject({ record: ['Dashboard.dashboard.speed'] });
    manualCheck.flush(checkWithVars());
    await settle();

    // Switching config file resets filter and custom draft inputs inside RecordSignals
    if (secondFile) {
      page.selectScenario(firstScenario);
      TestBed.tick();
      (await checkRequest()).flush(checkWithVars());
      await settle();
      const d2 = host.querySelector<HTMLDetailsElement>('[data-testid="record-signals"]')!;
      d2.open = true;
      TestBed.tick();
      const f2 = host.querySelector<HTMLInputElement>('[data-testid="record-signal-filter"]')!;
      f2.value = 'speed';
      f2.dispatchEvent(new Event('input'));
      const c2 = host.querySelector<HTMLInputElement>('[data-testid="record-signal-custom"]')!;
      c2.value = 'Engine.custom';
      c2.dispatchEvent(new Event('input'));
      TestBed.tick();
      page.selectFile(secondFile);
      TestBed.tick();
      (await checkRequest()).flush(checkWithVars());
      await settle();
      page.selectScenario(firstScenario);
      TestBed.tick();
      (await checkRequest()).flush(checkWithVars());
      await settle();
      const d3 = host.querySelector<HTMLDetailsElement>('[data-testid="record-signals"]')!;
      d3.open = true;
      TestBed.tick();
      expect(
        host.querySelector<HTMLInputElement>('[data-testid="record-signal-filter"]')!.value,
      ).toBe('');
      expect(
        host.querySelector<HTMLInputElement>('[data-testid="record-signal-custom"]')!.value,
      ).toBe('');
      page.selectFile('bad-lines.yaml');
      TestBed.tick();
      (await checkRequest()).flush(checkWithVars());
      await settle();
    }

    // Ended session with intent.scenario + intent.record restores selected signals
    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    const endedSessionMsg = {
      type: 'session',
      stream_seq: 40,
      session: {
        ...baseSession,
        id: '77',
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
          scenario: firstScenario,
          record: ['Engine.engine.mode'],
          speed: 1,
        },
      },
    };
    harness.fake.last().send(endedSessionMsg);
    harness.fake.last().send({ type: 'synced', stream_seq: 41, run_id: '77', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    const restoredCheck = await checkRequest();
    expect(restoredCheck.request.body).toMatchObject({
      scenario: firstScenario,
      record: ['Engine.engine.mode'],
    });
    restoredCheck.flush(checkWithVars());
    await settle();

    // Clear all omits record from intent and next check, and persists record: [] across language switch
    const detailsRestored = host.querySelector<HTMLDetailsElement>(
      '[data-testid="record-signals"]',
    )!;
    detailsRestored.open = true;
    TestBed.tick();
    host.querySelector<HTMLButtonElement>('[data-testid="record-signals-clear"]')!.click();
    TestBed.tick();
    expect(pageIntent.get().record).toBeUndefined();
    const clearedCheck = await checkRequest();
    expect((clearedCheck.request.body as Record<string, unknown>)['record']).toBeUndefined();
    clearedCheck.flush(checkWithVars());
    await settle();

    // Simulate JA -> EN language switch carryover on the SAME ended session whose intent.record is non-empty
    const lang = TestBed.inject(LanguageChoice);
    (lang as unknown as { reload: () => void }).reload = vi.fn();
    lang.choose('en');
    fixture.destroy();
    await harness.reconfigure([{ provide: PAGE_RELOAD, useValue: vi.fn() }]);
    const reloaded = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send({
      ...(server('ws-pass')[0] as Record<string, unknown>),
      session: endedSessionMsg.session,
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 1, run_id: '77', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    const afterLangCheck = await checkRequest();
    expect((afterLangCheck.request.body as Record<string, unknown>)['record']).toBeUndefined();
    afterLangCheck.flush(checkWithVars());
    await settle();
    expect(
      (reloaded.nativeElement as HTMLElement).querySelector('[data-testid="record-signals-count"]'),
    ).toBeNull();
    localStorage.removeItem('vehicle-sil-gui-language');
  });

  it('shows Record after failure input only with a scenario when record-after-fail is advertised, validates 1..600000, resets on file switch, restores from session.intent, and preserves clearing across language switch', async () => {
    const appWithTail = () => {
      const base = response('app') as { launcher: { version: { features: string[] } } };
      return {
        ...base,
        launcher: {
          ...base.launcher,
          version: {
            ...base.launcher.version,
            features: [...new Set([...base.launcher.version.features, 'record-after-fail'])],
          },
        },
      };
    };

    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    const secondFile = (response('configs') as { files: { path: string }[] }).files[1]?.path;

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(appWithTail());
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();
    const initialCheck = await checkRequest();
    expect(
      (initialCheck.request.body as Record<string, unknown>)['record_after_fail_ms'],
    ).toBeUndefined();
    initialCheck.flush(response('check-passed'));
    await settle();

    const host = fixture.nativeElement as HTMLElement;
    // Hidden without a scenario
    expect(host.querySelector('[data-testid="record-after-fail-ms"]')).toBeNull();

    const page = harness.runPage<{
      selectFile(f: string): void;
      selectScenario(s: string | null): void;
    }>(fixture);
    page.selectScenario(firstScenario);
    TestBed.tick();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    const tailInput = () =>
      host.querySelector<HTMLInputElement>('[data-testid="record-after-fail-ms"]')!;
    expect(tailInput()).not.toBeNull();
    expect(tailInput().value).toBe('');

    // Reject 0 and > 600000
    tailInput().value = '0';
    tailInput().dispatchEvent(new Event('input'));
    tailInput().dispatchEvent(new Event('blur'));
    TestBed.tick();
    expect(text(fixture, 'blocked')).toContain('失敗後の追加記録は 1 から 600000 までの整数');

    tailInput().value = '600001';
    tailInput().dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(text(fixture, 'blocked')).toContain('失敗後の追加記録は 1 から 600000 までの整数');

    // Valid value 300 is forwarded in check, pageIntent, and run
    tailInput().value = '300';
    tailInput().dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(pageIntent.get().record_after_fail_ms).toBe(300);

    const tailCheck = await checkRequest();
    expect(tailCheck.request.body).toMatchObject({
      scenario: firstScenario,
      record_after_fail_ms: 300,
    });
    tailCheck.flush(response('check-passed'));
    await advance(1);
    await settle();
    expect(text(fixture, 'blocked')).toBe('');

    button(fixture, 'start').click();
    const runReq = harness.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({
      scenario: firstScenario,
      record_after_fail_ms: 300,
    });
    runReq.flush(response('run'));

    // Switching config file resets recordAfterFailMs
    if (secondFile) {
      page.selectFile(secondFile);
      TestBed.tick();
      (await checkRequest()).flush(response('check-passed'));
      await settle();
      page.selectScenario(firstScenario);
      TestBed.tick();
      (await checkRequest()).flush(response('check-passed'));
      await settle();
      expect(tailInput().value).toBe('');
      page.selectFile('bad-lines.yaml');
      TestBed.tick();
      (await checkRequest()).flush(response('check-passed'));
      await settle();
    }

    // Ended session with intent.record_after_fail_ms restores '300'
    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    const endedSessionMsg = {
      type: 'session',
      stream_seq: 44,
      session: {
        ...baseSession,
        id: '88',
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
          scenario: firstScenario,
          record_after_fail_ms: 300,
          speed: 1,
        },
      },
    };
    harness.fake.last().send(endedSessionMsg);
    harness.fake.last().send({ type: 'synced', stream_seq: 45, run_id: '88', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    const restoredCheck = await checkRequest();
    expect(restoredCheck.request.body).toMatchObject({
      scenario: firstScenario,
      record_after_fail_ms: 300,
    });
    restoredCheck.flush(response('check-passed'));
    await settle();
    expect(tailInput().value).toBe('300');

    // Clearing the field omits record_after_fail_ms and persists empty across JA -> EN language switch
    tailInput().value = '';
    tailInput().dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(pageIntent.get().record_after_fail_ms).toBeUndefined();
    const clearedCheck = await checkRequest();
    expect(
      (clearedCheck.request.body as Record<string, unknown>)['record_after_fail_ms'],
    ).toBeUndefined();
    clearedCheck.flush(response('check-passed'));
    await settle();

    const lang = TestBed.inject(LanguageChoice);
    (lang as unknown as { reload: () => void }).reload = vi.fn();
    lang.choose('en');
    fixture.destroy();
    await harness.reconfigure([{ provide: PAGE_RELOAD, useValue: vi.fn() }]);
    const reloaded = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(appWithTail());
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send({
      ...(server('ws-pass')[0] as Record<string, unknown>),
      session: endedSessionMsg.session,
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 1, run_id: '88', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    const afterLangCheck = await checkRequest();
    expect(
      (afterLangCheck.request.body as Record<string, unknown>)['record_after_fail_ms'],
    ).toBeUndefined();
    afterLangCheck.flush(response('check-passed'));
    await settle();
    expect(
      (reloaded.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
        '[data-testid="record-after-fail-ms"]',
      )!.value,
    ).toBe('');
    localStorage.removeItem('vehicle-sil-gui-language');
  });

  it('shows Recorded signals on manual runs when manual-timeline is advertised, keeps record-after-fail scenario-only, and renders the manual timeline card', async () => {
    const appWithManualTimeline = () => {
      const base = response('app') as { launcher: { version: { features: string[] } } };
      return {
        ...base,
        launcher: {
          ...base.launcher,
          version: {
            ...base.launcher.version,
            features: [
              ...new Set([
                ...base.launcher.version.features,
                'record-signals',
                'record-after-fail',
                'manual-timeline',
              ]),
            ],
          },
        },
      };
    };
    const checkWithVars = () => {
      const base = response('check-passed') as {
        check: { participants: Record<string, unknown>[] };
      };
      return {
        ...base,
        check: {
          ...base.check,
          participants: [
            {
              name: 'Engine',
              enabled: true,
              manual: false,
              required: true,
              status: 'described',
              step_ms: 10,
              variables: [
                {
                  name: 'engine.speed',
                  type: 'integer',
                  causality: 'output',
                  unit: 'rpm',
                  min: 0,
                  max: 6000,
                  builtin: false,
                },
              ],
            },
          ],
        },
      };
    };

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(appWithManualTimeline());
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();
    (await checkRequest()).flush(checkWithVars());
    await settle();

    const host = fixture.nativeElement as HTMLElement;
    // Manual run (no scenario): Recorded signals is visible, while Record after failure stays hidden
    const details = host.querySelector<HTMLDetailsElement>('[data-testid="record-signals"]');
    expect(details).not.toBeNull();
    expect(host.querySelector('[data-testid="record-after-fail-ms"]')).toBeNull();

    details!.open = true;
    TestBed.tick();
    const opt = host.querySelector<HTMLInputElement>(
      '[data-testid="record-signal-option-Engine.engine.speed"] input[type="checkbox"]',
    )!;
    opt.click();
    TestBed.tick();
    expect(pageIntent.get().record).toEqual(['Engine.engine.speed']);

    const manualRecCheck = await checkRequest();
    expect((manualRecCheck.request.body as Record<string, unknown>)['scenario']).toBeUndefined();
    expect(manualRecCheck.request.body).toMatchObject({ record: ['Engine.engine.speed'] });
    manualRecCheck.flush(checkWithVars());
    await advance(1);
    await settle();

    button(fixture, 'start').click();
    const runReq = harness.http.expectOne('api/run');
    expect((runReq.request.body as Record<string, unknown>)['scenario']).toBeUndefined();
    expect(runReq.request.body).toMatchObject({ record: ['Engine.engine.speed'] });
    runReq.flush(response('run'));

    // Ended manual session with top-level timeline_url mounts the full-width manual timeline card (no scenario card)
    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    harness.fake.last().send({
      type: 'session',
      stream_seq: 50,
      session: {
        ...baseSession,
        id: 'manual-99',
        file: 'bad-lines.yaml',
        state: 'ended',
        scenario: null,
        timeline_url: 'api/timeline/manual-99',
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
          record: ['Engine.engine.speed'],
        },
      },
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 51, run_id: 'manual-99', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    await settle();

    expect(host.querySelector('[data-testid="scenario-card"]')).toBeNull();
    const manualCard = host.querySelector('[data-testid="manual-timeline-card"]');
    expect(manualCard).not.toBeNull();
    const link = manualCard!.querySelector<HTMLAnchorElement>(
      '[data-testid="manual-timeline-link"]',
    );
    expect(link?.getAttribute('href')).toContain('%2Fapi%2Ftimeline%2Fmanual-99');
    expect(manualCard!.querySelector('app-timeline-view')).not.toBeNull();
  });

  it('shows Record virtual-time ECU events checkbox on manual and scenario runs, sends record_events, restores from session.intent, resets on file switch, and preserves unchecking across language switch', async () => {
    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    const secondFile = (response('configs') as { files: { path: string }[] }).files[1]?.path;

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();
    const initCheck = await checkRequest();
    expect((initCheck.request.body as Record<string, unknown>)['record_events']).toBeUndefined();
    initCheck.flush(response('check-passed'));
    await settle();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('[data-testid="record-events"]')).not.toBeNull();

    const page = harness.runPage<{
      selectFile(f: string): void;
      selectScenario(s: string | null): void;
    }>(fixture);

    // Select a scenario -> checkbox remains visible (off by default)
    page.selectScenario(firstScenario);
    TestBed.tick();
    const scenCheck = await checkRequest();
    expect((scenCheck.request.body as Record<string, unknown>)['record_events']).toBeUndefined();
    scenCheck.flush(response('check-passed'));
    await settle();

    const cb = host.querySelector<HTMLInputElement>(
      '[data-testid="record-events"] input[type="checkbox"]',
    )!;
    expect(cb).not.toBeNull();
    expect(cb.checked).toBe(false);

    // Enable checkbox -> sends record_events: true on api/check, pageIntent, and api/run
    cb.click();
    TestBed.tick();
    expect(pageIntent.get().record_events).toBe(true);
    const enabledCheck = await checkRequest();
    expect(enabledCheck.request.body).toMatchObject({ record_events: true });
    enabledCheck.flush(response('check-passed'));
    await advance(1);
    await settle();

    button(fixture, 'start').click();
    const runReq = harness.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({ record_events: true });
    runReq.flush(response('run'));

    // Switching config file resets recordEvents back to false
    if (secondFile) {
      page.selectFile(secondFile);
      TestBed.tick();
      const otherCheck = await checkRequest();
      expect((otherCheck.request.body as Record<string, unknown>)['record_events']).toBeUndefined();
      otherCheck.flush(response('check-passed'));
      await settle();

      page.selectFile('bad-lines.yaml');
      TestBed.tick();
      const backCheck = await checkRequest();
      backCheck.flush(response('check-passed'));
      await settle();
    }

    // Ended session with intent.record_events: true restores checkbox
    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    harness.fake.last().send({
      type: 'session',
      stream_seq: 60,
      session: {
        ...baseSession,
        id: 'ev-run-1',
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
          scenario: firstScenario,
          record_events: true,
        },
      },
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 61, run_id: 'ev-run-1', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    const restoredCheck = await checkRequest();
    expect(restoredCheck.request.body).toMatchObject({ record_events: true });
    restoredCheck.flush(response('check-passed'));
    await settle();

    // Unchecking clears record_events and persists false across language switch via language.keep('run', ...)
    const restoredCb = host.querySelector<HTMLInputElement>(
      '[data-testid="record-events"] input[type="checkbox"]',
    )!;
    expect(restoredCb.checked).toBe(true);
    restoredCb.click();
    TestBed.tick();
    expect(pageIntent.get().record_events).toBeUndefined();
    const uncheckedCheck = await checkRequest();
    expect(
      (uncheckedCheck.request.body as Record<string, unknown>)['record_events'],
    ).toBeUndefined();
    uncheckedCheck.flush(response('check-passed'));
    await settle();

    const lang = TestBed.inject(LanguageChoice);
    (lang as unknown as { reload: () => void }).reload = vi.fn();
    lang.choose('en');
    const kept = JSON.parse(sessionStorage.getItem('vehicle-sil-gui-carry') ?? '{}') as Record<
      string,
      unknown
    >;
    expect(readRunChoices(kept['run'])?.recordEvents).toBe(false);
    sessionStorage.removeItem('vehicle-sil-gui-carry');
    localStorage.removeItem('vehicle-sil-gui-language');
  });

  it('shows Record virtual-time CAN frames checkbox on manual and scenario runs, sends record_can, restores from session.intent, resets on file switch, and preserves unchecking across language switch', async () => {
    const firstScenario = (response('scenarios') as { scenarios: { path: string }[] }).scenarios[0]
      .path;
    const secondFile = (response('configs') as { files: { path: string }[] }).files[1]?.path;

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();
    const initCheck = await checkRequest();
    expect((initCheck.request.body as Record<string, unknown>)['record_can']).toBeUndefined();
    initCheck.flush(response('check-passed'));
    await settle();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('[data-testid="record-can"]')).not.toBeNull();

    const page = harness.runPage<{
      selectFile(f: string): void;
      selectScenario(s: string | null): void;
    }>(fixture);

    // Select a scenario -> checkbox remains visible (off by default)
    page.selectScenario(firstScenario);
    TestBed.tick();
    const scenCheck = await checkRequest();
    expect((scenCheck.request.body as Record<string, unknown>)['record_can']).toBeUndefined();
    scenCheck.flush(response('check-passed'));
    await settle();

    const cb = host.querySelector<HTMLInputElement>(
      '[data-testid="record-can"] input[type="checkbox"]',
    )!;
    expect(cb).not.toBeNull();
    expect(cb.checked).toBe(false);

    // Enable checkbox -> sends record_can: true on api/check, pageIntent, and api/run
    cb.click();
    TestBed.tick();
    expect(pageIntent.get().record_can).toBe(true);
    const enabledCheck = await checkRequest();
    expect(enabledCheck.request.body).toMatchObject({ record_can: true });
    enabledCheck.flush(response('check-passed'));
    await advance(1);
    await settle();

    button(fixture, 'start').click();
    const runReq = harness.http.expectOne('api/run');
    expect(runReq.request.body).toMatchObject({ record_can: true });
    runReq.flush(response('run'));

    // Switching config file resets recordCan back to false
    if (secondFile) {
      page.selectFile(secondFile);
      TestBed.tick();
      const otherCheck = await checkRequest();
      expect((otherCheck.request.body as Record<string, unknown>)['record_can']).toBeUndefined();
      otherCheck.flush(response('check-passed'));
      await settle();

      page.selectFile('bad-lines.yaml');
      TestBed.tick();
      const backCheck = await checkRequest();
      backCheck.flush(response('check-passed'));
      await settle();
    }

    // Ended session with intent.record_can: true restores checkbox
    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    harness.fake.last().send({
      type: 'session',
      stream_seq: 62,
      session: {
        ...baseSession,
        id: 'can-run-1',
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
          scenario: firstScenario,
          record_can: true,
        },
      },
    });
    harness.fake.last().send({ type: 'synced', stream_seq: 63, run_id: 'can-run-1', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    const restoredCheck = await checkRequest();
    expect(restoredCheck.request.body).toMatchObject({ record_can: true });
    restoredCheck.flush(response('check-passed'));
    await settle();

    // Unchecking clears record_can and persists false across language switch via language.keep('run', ...)
    const restoredCb = host.querySelector<HTMLInputElement>(
      '[data-testid="record-can"] input[type="checkbox"]',
    )!;
    expect(restoredCb.checked).toBe(true);
    restoredCb.click();
    TestBed.tick();
    expect(pageIntent.get().record_can).toBeUndefined();
    const uncheckedCheck = await checkRequest();
    expect((uncheckedCheck.request.body as Record<string, unknown>)['record_can']).toBeUndefined();
    uncheckedCheck.flush(response('check-passed'));
    await settle();

    const lang = TestBed.inject(LanguageChoice);
    (lang as unknown as { reload: () => void }).reload = vi.fn();
    lang.choose('en');
    const kept = JSON.parse(sessionStorage.getItem('vehicle-sil-gui-carry') ?? '{}') as Record<
      string,
      unknown
    >;
    expect(readRunChoices(kept['run'])?.recordCan).toBe(false);
    sessionStorage.removeItem('vehicle-sil-gui-carry');
    localStorage.removeItem('vehicle-sil-gui-language');
  });

  it('shows accurate CAN chip text when live CAN is off due to no-can-networks or unsupported (B4)', async () => {
    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    const host = fixture.nativeElement as HTMLElement;
    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    const emptyDrops = { total: 0, queue: 0, stream: 0, untimed: 0, buffer: 0, by_network: {} };

    harness.fake.last().send({
      type: 'session',
      stream_seq: 70,
      session: {
        ...baseSession,
        id: 'can-off-net',
        file: 'bad-lines.yaml',
        state: 'running',
        intent: { disable: [], manual: [], record_can: true },
        can: {
          state: 'off',
          reason: 'no-can-networks',
          networks: [],
          total_frames: 0,
          kept_frames: 0,
          oldest_seq: null,
          latest_seq: 0,
          dropped: emptyDrops,
        },
      },
    });
    harness.fake
      .last()
      .send({ type: 'synced', stream_seq: 71, run_id: 'can-off-net', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    await settle();
    expect(host.querySelector('[data-testid="run-can-count"]')?.textContent?.trim()).toBe(
      'CAN ネットワークなし',
    );

    harness.fake.last().send({
      type: 'session',
      stream_seq: 72,
      session: {
        ...baseSession,
        id: 'can-off-unsup',
        file: 'bad-lines.yaml',
        state: 'running',
        intent: { disable: [], manual: [], record_can: true },
        can: {
          state: 'off',
          reason: 'unsupported',
          networks: [],
          total_frames: 0,
          kept_frames: 0,
          oldest_seq: null,
          latest_seq: 0,
          dropped: emptyDrops,
        },
      },
    });
    harness.fake
      .last()
      .send({ type: 'synced', stream_seq: 73, run_id: 'can-off-unsup', last_seq: 1 });
    await advance(BATCH_MS);
    TestBed.tick();
    await settle();
    expect(host.querySelector('[data-testid="run-can-count"]')?.textContent?.trim()).toBe(
      'ライブ CAN 非対応',
    );
  });

  it('enables Record virtual-time CAN frames, expands Advanced options, and clears ?recordCan=1 when opened from /can CTA', async () => {
    const queryMap = convertToParamMap({ recordCan: '1' });
    const queryParams$ = new BehaviorSubject(queryMap);
    const navigateSpy = vi.fn().mockResolvedValue(true);

    await harness.reconfigure([
      {
        provide: ActivatedRoute,
        useValue: {
          queryParamMap: queryParams$.asObservable(),
          fragment: new BehaviorSubject<string | null>(null).asObservable(),
          snapshot: { queryParamMap: queryMap },
        },
      },
      {
        provide: Router,
        useValue: { navigate: navigateSpy },
      },
    ]);

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    harness.fake.last().send(server('ws-pass')[1]);
    await advance(BATCH_MS);
    TestBed.tick();

    const checkReq = await checkRequest();
    expect(checkReq.request.body).toMatchObject({ record_can: true });
    checkReq.flush(response('check-passed'));
    await settle();

    const host = fixture.nativeElement as HTMLElement;
    const details = host.querySelector<HTMLDetailsElement>('[data-testid="advanced-options"]');
    const cb = host.querySelector<HTMLInputElement>(
      '[data-testid="record-can"] input[type="checkbox"]',
    );
    expect(details?.open).toBe(true);
    expect(cb?.checked).toBe(true);
    expect(pageIntent.get().record_can).toBe(true);
    expect(navigateSpy).toHaveBeenCalledWith(
      [],
      expect.objectContaining({
        queryParams: { recordCan: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      }),
    );

    // Unchecking after auto-enable stays unchecked.
    cb!.click();
    TestBed.tick();
    const uncheckedReq = await checkRequest();
    expect((uncheckedReq.request.body as Record<string, unknown>)['record_can']).toBeUndefined();
    uncheckedReq.flush(response('check-passed'));
    await settle();
    expect(cb?.checked).toBe(false);
  });

  it('keeps Record virtual-time CAN frames enabled on ?recordCan=1 even when api/configs finishes before a delayed WS hello with an ended record_can=false session', async () => {
    const queryMap = convertToParamMap({ recordCan: '1' });
    const queryParams$ = new BehaviorSubject(queryMap);
    const navigateSpy = vi.fn().mockResolvedValue(true);

    await harness.reconfigure([
      {
        provide: ActivatedRoute,
        useValue: {
          queryParamMap: queryParams$.asObservable(),
          fragment: new BehaviorSubject<string | null>(null).asObservable(),
          snapshot: { queryParamMap: queryMap },
        },
      },
      {
        provide: Router,
        useValue: { navigate: navigateSpy },
      },
    ]);

    const fixture = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    // api/configs completes before WS hello arrives (simulating direct / new-tab load).
    await settle();
    expect(navigateSpy).not.toHaveBeenCalled();

    // Delayed WS hello arrives carrying a previously ended session with record_can: false.
    const baseHello = server('ws-pass')[0] as Record<string, unknown>;
    const baseSession = (server('ws-pass')[3] as { session: Record<string, unknown> }).session;
    harness.fake.last().open();
    harness.fake.last().send({
      ...baseHello,
      session: {
        ...baseSession,
        id: 'ended-no-can-1',
        file: 'bad-lines.yaml',
        state: 'ended',
        intent: { disable: [], manual: [], record_can: false },
        launcher: {
          mode: 'cold',
          running: false,
          process_alive: false,
          exit_code: 0,
          signal: null,
          silent_s: null,
        },
      },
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

    const host = fixture.nativeElement as HTMLElement;
    const details = host.querySelector<HTMLDetailsElement>('[data-testid="advanced-options"]');
    const cb = host.querySelector<HTMLInputElement>(
      '[data-testid="record-can"] input[type="checkbox"]',
    );
    expect(details?.open).toBe(true);
    expect(cb?.checked).toBe(true);
    expect(pageIntent.get().record_can).toBe(true);
    expect(navigateSpy).toHaveBeenCalledWith(
      [],
      expect.objectContaining({
        queryParams: { recordCan: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      }),
    );
  });
});
