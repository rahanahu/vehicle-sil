import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { BATCH_MS } from '@vehicle-sil/gui-client';
import { FakeWebSockets, protocolExamples } from '@vehicle-sil/gui-client/testing';
import { LanguageChoice, PAGE_RELOAD } from '../core/i18n/language-choice';
import { createRunPageHarness } from './run-page-test-harness';

describe('RunPage: sub-tabs, jumps, badges, and collapsible advanced options', () => {
  const harness = createRunPageHarness(() => new FakeWebSockets(), {
    useFakeTimers: () => vi.useFakeTimers(),
    useRealTimers: () => vi.useRealTimers(),
    advanceTimersByTimeAsync: (ms) => vi.advanceTimersByTimeAsync(ms),
  });
  const { response, server, advance, settle, checkRequest, openWithFiles } = harness;

  beforeAll(async () => {
    harness.setExamples(await protocolExamples());
  });

  beforeEach(async () => {
    await harness.setup();
  });

  afterEach(() => {
    localStorage.removeItem('vehicle-sil-gui-language');
    harness.teardown();
  });

  it('defaults to Overview / Scenario tab and switches tabs via clicks and arrow/Home/End keys', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    const root = fixture.nativeElement as HTMLElement;
    const overviewBtn = harness.button(fixture, 'run-subtab-overview');
    const logsBtn = harness.button(fixture, 'run-subtab-logs');
    const diagBtn = harness.button(fixture, 'run-subtab-diagnostics');
    const overviewPanel = root.querySelector<HTMLElement>('[data-testid="run-tabpanel-overview"]')!;
    const logsPanel = root.querySelector<HTMLElement>('[data-testid="run-tabpanel-logs"]')!;
    const diagPanel = root.querySelector<HTMLElement>('[data-testid="run-tabpanel-diagnostics"]')!;

    expect(overviewBtn.getAttribute('aria-selected')).toBe('true');
    expect(overviewBtn.getAttribute('tabindex')).toBe('0');
    expect(logsBtn.getAttribute('aria-selected')).toBe('false');
    expect(logsBtn.getAttribute('tabindex')).toBe('-1');
    expect(diagBtn.getAttribute('aria-selected')).toBe('false');
    expect(overviewPanel.hidden).toBe(false);
    expect(logsPanel.hidden).toBe(true);
    expect(diagPanel.hidden).toBe(true);

    logsBtn.click();
    TestBed.tick();
    expect(logsBtn.getAttribute('aria-selected')).toBe('true');
    expect(logsBtn.getAttribute('tabindex')).toBe('0');
    expect(overviewPanel.hidden).toBe(true);
    expect(logsPanel.hidden).toBe(false);
    expect(diagPanel.hidden).toBe(true);

    diagBtn.click();
    TestBed.tick();
    expect(diagBtn.getAttribute('aria-selected')).toBe('true');
    expect(diagPanel.hidden).toBe(false);
    expect(logsPanel.hidden).toBe(true);

    // ArrowRight wraps from diagnostics -> overview
    diagBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    TestBed.tick();
    expect(overviewBtn.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(overviewBtn);

    // ArrowLeft wraps from overview -> diagnostics
    overviewBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    TestBed.tick();
    expect(diagBtn.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(diagBtn);

    // Home jumps to overview; End jumps to diagnostics
    diagBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    TestBed.tick();
    expect(overviewBtn.getAttribute('aria-selected')).toBe('true');
    overviewBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    TestBed.tick();
    expect(diagBtn.getAttribute('aria-selected')).toBe('true');
  });

  it('shows warning/error badges on Logs and Check & Status tabs for problems, check failures, and lateness', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-failed'));
    await settle();

    const root = fixture.nativeElement as HTMLElement;
    const diagBadge = root.querySelector<HTMLElement>(
      '[data-testid="run-subtab-diagnostics-badge"]',
    );
    expect(diagBadge).not.toBeNull();
    expect(diagBadge?.getAttribute('data-tone')).toBe('error');

    // Warning-only state: usage guidance requires variant selection
    const page = harness.runPage<{ selectFile(file: string): void }>(fixture);
    page.selectFile('forever.yaml');
    await settle();
    const baseCheck = (response('check-passed') as { check: object }).check;
    (await checkRequest()).flush({
      check: {
        ...baseCheck,
        result: 'usage',
        variants: ['a', 'b'],
        variant: null,
      },
    });
    await settle();

    const warnBadge = root.querySelector<HTMLElement>(
      '[data-testid="run-subtab-diagnostics-badge"]',
    );
    expect(warnBadge?.getAttribute('data-tone')).toBe('warn');

    // Clear check warning and feed ws-launcher-crash for Logs error badge
    page.selectFile('simulation.yaml');
    await settle();
    (await checkRequest()).flush(response('check-passed'));
    await settle();
    expect(root.querySelector('[data-testid="run-subtab-diagnostics-badge"]')).toBeNull();
    expect(root.querySelector('[data-testid="run-subtab-logs-badge"]')).toBeNull();

    for (const msg of server('ws-launcher-crash').slice(2)) {
      harness.fake.last().send(msg);
    }
    await settle();
    expect(harness.text(fixture, 'run-subtab-logs-badge')).toContain('2');
    expect(
      root.querySelector('[data-testid="run-subtab-logs-badge"]')?.getAttribute('data-tone'),
    ).toBe('error');
  });

  it('adds a Check & Status warning badge when simulation falls behind real time', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    const wsTime = server('ws-time');
    const pausedTimeMsg = wsTime.find(
      (m) => (m as { event?: { event?: string; sim_ms?: number } }).event?.event === 'time',
    ) as { run_id: string; stream_seq: number; event: { seq: number } } | undefined;
    for (const msg of wsTime) {
      harness.fake.last().send(msg);
      if (msg === pausedTimeMsg) break;
    }
    await advance(BATCH_MS);
    await settle();

    const root = fixture.nativeElement as HTMLElement;
    const beforeCount = Number(
      root
        .querySelector('[data-testid="run-subtab-diagnostics-badge"]')
        ?.textContent?.match(/\d+/)?.[0] ?? '0',
    );

    if (pausedTimeMsg) {
      harness.fake.last().send({
        type: 'event',
        stream_seq: pausedTimeMsg.stream_seq + 1,
        run_id: pausedTimeMsg.run_id,
        event: {
          event: 'time',
          seq: pausedTimeMsg.event.seq + 1,
          t_ms: 2000,
          sim_ms: 100,
          actual_speed: 0.4,
          late_steps: 2,
          max_late_ms: 45,
          slipped_ms: 45,
          late_ms: 20,
        },
      });
    }
    await advance(BATCH_MS);
    await settle();
    const lateBadge = root.querySelector<HTMLElement>(
      '[data-testid="run-subtab-diagnostics-badge"]',
    );
    expect(lateBadge?.getAttribute('data-tone')).toBe('warn');
    const afterCount = Number(lateBadge?.textContent?.match(/\d+/)?.[0] ?? '0');
    expect(afterCount).toBe(beforeCount + 1);
  });

  it('auto-switches sub-tabs and focuses target headings on jumps, show helpers, and URL fragments', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    for (const msg of server('ws-launcher-crash').slice(2)) {
      harness.fake.last().send(msg);
    }
    await settle();

    const root = fixture.nativeElement as HTMLElement;
    const page = harness.runPage<{
      activeTab(): string;
      showProblems(): void;
      showStderr(): void;
      showLauncherLog(): void;
      showDetails(): void;
      jumpTo(targetId: string): void;
      logSource(): string;
    }>(fixture);

    expect(page.activeTab()).toBe('overview');

    page.showProblems();
    TestBed.tick();
    await advance(0);
    expect(page.activeTab()).toBe('logs');
    expect(document.activeElement).toBe(root.querySelector('#run-problems'));

    page.showStderr();
    TestBed.tick();
    await advance(0);
    expect(page.activeTab()).toBe('logs');
    expect(document.activeElement).toBe(root.querySelector('#run-stderr'));

    page.showLauncherLog();
    TestBed.tick();
    await advance(0);
    expect(page.activeTab()).toBe('logs');
    expect(page.logSource()).toBe('vehicle_sil_launch');
    expect(document.activeElement).toBe(root.querySelector('#run-log'));

    page.jumpTo('run-check');
    TestBed.tick();
    await advance(0);
    expect(page.activeTab()).toBe('diagnostics');
    expect(document.activeElement).toBe(root.querySelector('#run-check'));

    page.showDetails();
    TestBed.tick();
    await advance(0);
    expect(page.activeTab()).toBe('overview');
    expect(document.activeElement).toBe(root.querySelector('#run-result'));

    // Angular Router fragment navigation triggers auto-switch too
    await TestBed.inject(Router).navigate([], { fragment: 'run-participants' });
    TestBed.tick();
    await advance(0);
    expect(page.activeTab()).toBe('diagnostics');
    expect(document.activeElement).toBe(root.querySelector('#run-participants'));
  });

  it('keeps Advanced Options collapsed by default, auto-opens on non-default values, and resets on file switch', async () => {
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    const root = fixture.nativeElement as HTMLElement;
    const details = root.querySelector<HTMLDetailsElement>('[data-testid="advanced-options"]')!;
    const summary = root.querySelector<HTMLElement>('[data-testid="advanced-options-summary"]')!;
    const page = harness.runPage<{
      advancedOpen(): boolean;
      activeAdvancedCount(): number;
      selectFile(file: string): void;
    }>(fixture);

    expect(details.open).toBe(false);
    expect(page.activeAdvancedCount()).toBe(0);
    expect(root.querySelector('[data-testid="advanced-options-count"]')).toBeNull();

    // User manually expands and collapses <details>
    summary.click();
    details.dispatchEvent(new Event('toggle'));
    TestBed.tick();
    expect(details.open).toBe(true);
    expect(page.advancedOpen()).toBe(true);
    summary.click();
    details.dispatchEvent(new Event('toggle'));
    TestBed.tick();
    expect(details.open).toBe(false);

    // Entering stop-at-ms activates advanced count badge & auto-opens <details>
    const stopInput = root.querySelector<HTMLInputElement>('[data-testid="stop-at-ms"]')!;
    stopInput.value = '250';
    stopInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(page.activeAdvancedCount()).toBe(1);
    expect(details.open).toBe(true);
    expect(harness.text(fixture, 'advanced-options-count')).toContain('1');

    // Clearing stop-at-ms leaves <details> open so controls do not jump under the cursor
    stopInput.value = '';
    stopInput.dispatchEvent(new Event('input'));
    TestBed.tick();
    expect(page.activeAdvancedCount()).toBe(0);
    expect(details.open).toBe(true);

    // Ended session on simulation.yaml has stop_at_ms -> switching to forever.yaml collapses, switching back auto-opens
    for (const msg of server('ws-pass')) {
      harness.fake.last().send(msg);
    }
    await settle();
    expect(page.activeAdvancedCount()).toBe(1);
    expect(details.open).toBe(true);

    page.selectFile('forever.yaml');
    await settle();
    (await checkRequest()).flush(response('check-passed'));
    await settle();
    expect(page.activeAdvancedCount()).toBe(0);
    expect(details.open).toBe(false);

    page.selectFile('simulation.yaml');
    await settle();
    (await checkRequest()).flush(response('check-passed'));
    await settle();
    expect(page.activeAdvancedCount()).toBe(1);
    expect(details.open).toBe(true);
  });

  it('preserves the active sub-tab across language switch remounts', async () => {
    await harness.reconfigure([{ provide: PAGE_RELOAD, useValue: vi.fn() }]);
    const fixture = await openWithFiles();
    (await checkRequest()).flush(response('check-passed'));
    await settle();

    harness.button(fixture, 'run-subtab-logs').click();
    TestBed.tick();

    const language = TestBed.inject(LanguageChoice);
    language.choose('en');
    fixture.destroy();
    await harness.reconfigure([{ provide: PAGE_RELOAD, useValue: vi.fn() }]);
    const second = harness.createFixture();
    TestBed.tick();
    harness.http.expectOne('api/app').flush(response('app'));
    harness.http.expectOne('api/configs').flush(response('configs'));
    harness.fake.last().open();
    harness.fake.last().send(server('ws-pass')[0]);
    await settle();
    const logsBtn = harness.button(second, 'run-subtab-logs');
    expect(logsBtn.getAttribute('aria-selected')).toBe('true');
    second.destroy();
  });
});
