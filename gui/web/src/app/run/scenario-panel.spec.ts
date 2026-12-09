import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { FrontResult, RunResult, ScenarioView } from '@vehicle-sil/gui-client';
import { ResultPanel } from './result-panel';
import { ScenarioPanel, timelinePageUrl } from './scenario-panel';

function scenario(extra: Partial<ScenarioView> = {}): ScenarioView {
  return {
    file: 'scenarios/fails.yaml',
    name: 'fails',
    stepCount: 3,
    steps: [],
    stepsOmitted: 0,
    status: null,
    handedOver: false,
    overAtMs: null,
    ...extra,
  };
}

@Component({
  imports: [ScenarioPanel],
  template: `<app-scenario-panel
    [scenario]="scenario()"
    [variant]="variant()"
    [timelineUrl]="timelineUrl()"
    [initialCursor]="initialCursor()"
    [running]="running()"
    [paused]="paused()"
    [crashed]="crashed()"
    [rerunAllowed]="rerunAllowed()"
    [recordAfterFailRerunMs]="recordAfterFailRerunMs()"
    (rerun)="reruns = reruns + 1"
    (rerunWithTail)="tailReruns.push($event)"
  />`,
})
class Host {
  readonly scenario = signal<ScenarioView>(scenario());
  readonly variant = signal<string | null>(null);
  readonly timelineUrl = signal<string | null>(null);
  readonly initialCursor = signal<number | null>(null);
  readonly running = signal(false);
  readonly paused = signal(false);
  readonly crashed = signal(false);
  readonly rerunAllowed = signal<boolean | null>(null);
  readonly recordAfterFailRerunMs = signal<number | null>(null);
  reruns = 0;
  readonly tailReruns: number[] = [];
}

describe('ScenarioPanel', () => {
  let fixture: ComponentFixture<Host>;
  const link = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>(
      '[data-testid="scenario-timeline"]',
    );
  const handover = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(
      '[data-testid="scenario-handover"]',
    );

  beforeEach(async () => {
    fixture = TestBed.createComponent(Host);
    await fixture.whenStable();
  });

  it('links the timeline page once the run has left a timeline file, in a new tab with the opener', async () => {
    expect(link()).toBeNull();
    fixture.componentInstance.scenario.set(scenario({ status: 'failed' }));
    fixture.componentInstance.timelineUrl.set('api/timeline/3');
    await fixture.whenStable();
    const a = link();
    expect(a?.getAttribute('href')).toBe('timeline/?src=%2Fapi%2Ftimeline%2F3&lang=ja');
    expect(a?.target).toBe('_blank');
    // The new tab gets a copy of this tab's sessionStorage (the token) only with an opener
    expect(a?.rel).toBe('opener');
  });

  it('puts no token in the address of the page and encodes optional at timestamp', () => {
    expect(timelinePageUrl('api/timeline/12', 'en')).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2F12&lang=en',
    );
    expect(timelinePageUrl('api/timeline/12', 'ja', 50)).toBe(
      'timeline/?src=%2Fapi%2Ftimeline%2F12&at=50&lang=ja',
    );
  });

  it('auto-expands embedded timeline when initialCursor is provided even for a passed scenario', async () => {
    fixture.componentInstance.scenario.set(scenario({ status: 'passed' }));
    fixture.componentInstance.timelineUrl.set('api/timeline/7');
    fixture.componentInstance.initialCursor.set(40);
    await fixture.whenStable();

    const toggle = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      '[data-testid="timeline-toggle"]',
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  });

  it('shows the handover badge only for an active non-crashed passed handover run', async () => {
    expect(handover()).toBeNull();

    fixture.componentInstance.running.set(true);
    fixture.componentInstance.paused.set(true);
    fixture.componentInstance.scenario.set(
      scenario({ status: 'passed', handedOver: true, overAtMs: 500 }),
    );
    await fixture.whenStable();
    expect(handover()?.textContent).toContain('500 ms');
    expect(handover()?.textContent).toContain('一時停止しています');

    // Resumed after handover
    fixture.componentInstance.paused.set(false);
    await fixture.whenStable();
    expect(handover()?.textContent).toContain('500 ms');
    expect(handover()?.textContent).toContain('引き継ぎました');

    // Hidden when crashed, ended (running=false), or failed/incomplete/non-handedOver
    fixture.componentInstance.crashed.set(true);
    await fixture.whenStable();
    expect(handover()).toBeNull();

    fixture.componentInstance.crashed.set(false);
    fixture.componentInstance.running.set(false);
    await fixture.whenStable();
    expect(handover()).toBeNull();

    fixture.componentInstance.running.set(true);
    for (const bad of [
      { status: 'failed' as const, handedOver: true },
      { status: 'incomplete' as const, handedOver: true },
      { status: 'passed' as const, handedOver: false },
    ]) {
      fixture.componentInstance.scenario.set(scenario({ ...bad, overAtMs: 500 }));
      await fixture.whenStable();
      expect(handover()).toBeNull();
    }
  });

  it('renders template file:line provenance, step name, call_stack, case, and skipped state', async () => {
    fixture.componentInstance.scenario.set(
      scenario({
        file: 'scenarios/cases.yaml',
        name: 'load cases',
        case: '定格',
        status: 'failed',
        steps: [
          {
            index: 1,
            file: 'scenarios/cases.yaml',
            line: 12,
            kind: 'set',
            name: null,
            text: 'set Engine.engine.throttle = 50',
            status: 'passed',
            start_ms: 0,
            at_ms: 0,
            end_ms: 0,
            code: null,
            message: null,
            call_stack: null,
          },
          {
            index: 2,
            file: 'scenarios/templates/check.yaml',
            line: 22,
            kind: 'expect',
            name: '定格: speed check',
            text: 'expect Engine.engine.speed ge 1700',
            status: 'failed',
            start_ms: 50,
            at_ms: 250,
            end_ms: 250,
            code: 'scenario-failed',
            message: 'too slow',
            call_stack: [
              {
                file: 'scenarios/cases.yaml',
                line: 31,
                name: 'run load check',
                params: { throttle: 50, label: '定格' },
              },
            ],
          },
          {
            index: 3,
            file: null,
            line: null,
            kind: 'expect',
            name: null,
            text: 'expect Engine.engine.turbo le 0.1',
            status: 'skipped',
            start_ms: null,
            at_ms: null,
            end_ms: null,
            code: 'scenario-skipped',
            message: 'absent variable',
            call_stack: null,
          },
        ],
      }),
    );
    await fixture.whenStable();

    const root = fixture.nativeElement as HTMLElement;
    const nameSpan = root.querySelector('.file > span:not(.case):not(.variant-badge)');
    expect(nameSpan?.textContent).toBe('（load cases）');
    expect(nameSpan?.querySelector('span[lang="en"]')?.textContent).toBe('load cases');
    expect(root.querySelector('[data-testid="scenario-case"]')?.textContent).toContain('定格');

    const rows = root.querySelectorAll<HTMLTableRowElement>('[data-testid="scenario-step"]');
    expect(rows.length).toBe(3);

    // Same file as root scenario -> line number only, no step name or call stack
    expect(rows[0]?.querySelector('.line')?.textContent?.trim()).toBe('12');
    expect(rows[0]?.querySelector('[data-testid="scenario-step-name"]')).toBeNull();
    expect(rows[0]?.querySelector('[data-testid="scenario-step-call-stack"]')).toBeNull();

    // Template file -> file:line, step name, and call_stack summary
    expect(rows[1]?.querySelector('.line')?.textContent?.trim()).toBe(
      'scenarios/templates/check.yaml:22',
    );
    expect(rows[1]?.querySelector('[data-testid="scenario-step-name"]')?.textContent).toBe(
      '定格: speed check',
    );
    const stackEl = rows[1]?.querySelector<HTMLElement>('[data-testid="scenario-step-call-stack"]');
    expect(stackEl?.textContent).toContain('scenarios/cases.yaml:31');
    expect(stackEl?.textContent).toContain('run load check');
    expect(stackEl?.textContent).toContain('throttle=50');

    // Null line -> em-dash, skipped state -> localized label
    expect(rows[2]?.querySelector('.line')?.textContent?.trim()).toBe('—');
    expect(rows[2]?.querySelector('.state')?.textContent).toContain('飛ばした');
  });

  it('renders 500+ steps with long provenance strings and skipped status cleanly', async () => {
    const longFile = `scenarios/templates/${'nested_'.repeat(20)}step.yaml`;
    const longName = `手順_${'長い名前_'.repeat(20)}`;
    const steps = Array.from({ length: 520 }, (_, i) => ({
      index: i + 1,
      file: i % 2 === 0 ? longFile : 'scenarios/large.yaml',
      line: i + 10,
      kind: 'set' as const,
      name: i === 0 ? longName : `step ${i + 1}`,
      text: `set Body.level = ${i % 100}`,
      status: i === 519 ? ('skipped' as const) : ('passed' as const),
      start_ms: i,
      at_ms: i,
      end_ms: i,
      code: i === 519 ? 'scenario-skipped' : null,
      message: i === 519 ? 'absent variable' : null,
      call_stack:
        i === 0
          ? [{ file: 'scenarios/large.yaml', line: 5, name: 'call', params: { p: 'x'.repeat(80) } }]
          : null,
    }));
    fixture.componentInstance.scenario.set(
      scenario({
        file: 'scenarios/large.yaml',
        name: 'large',
        case: '長大ケース_' + 'c'.repeat(80),
        stepCount: 520,
        status: 'passed',
        steps,
      }),
    );
    await fixture.whenStable();

    const root = fixture.nativeElement as HTMLElement;
    const rows = root.querySelectorAll<HTMLTableRowElement>('[data-testid="scenario-step"]');
    expect(rows.length).toBe(520);
    expect(rows[0]?.querySelector('.line')?.textContent?.trim()).toBe(`${longFile}:10`);
    expect(rows[0]?.querySelector('[data-testid="scenario-step-name"]')?.textContent).toBe(
      longName,
    );
    expect(rows[519]?.querySelector('.state')?.textContent).toContain('飛ばした');
  });

  it('auto-expands timeline to failed step, jumps to clicked step, renders params, and emits rerun', async () => {
    fixture.componentInstance.rerunAllowed.set(true);
    fixture.componentInstance.timelineUrl.set('api/timeline/9');
    fixture.componentInstance.scenario.set(
      scenario({
        case: '定格',
        params: [
          { name: 'target_throttle', value: 50, from: 'case' },
          { name: 'min_speed', value: 2500, from: 'request_file' },
        ],
        status: 'failed',
        steps: [
          {
            index: 1,
            file: 'scenarios/cases.yaml',
            line: 10,
            kind: 'set',
            name: null,
            text: 'set Engine.engine.throttle = 50',
            status: 'passed',
            start_ms: 0,
            at_ms: 0,
            end_ms: 0,
            code: null,
            message: null,
            call_stack: null,
          },
          {
            index: 2,
            file: 'scenarios/templates/check.yaml',
            line: 18,
            kind: 'expect',
            name: 'speed tracking',
            text: 'expect Dashboard.dashboard.engine_speed near Engine.engine.speed',
            status: 'failed',
            start_ms: 50,
            at_ms: 150,
            end_ms: 150,
            code: 'scenario-failed',
            message: 'it was 1600 (150 ms) while Engine.engine.speed was 1800 (150 ms)',
            call_stack: [
              {
                file: 'scenarios/cases.yaml',
                line: 30,
                name: 'load check',
                params: { throttle: 50 },
              },
            ],
          },
        ],
      }),
    );
    await fixture.whenStable();

    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[data-testid="scenario-params"]')?.textContent).toContain(
      'min_speed',
    );
    expect(root.querySelector('[data-testid="scenario-params"]')?.textContent).toContain('上書き');
    const toggle = root.querySelector<HTMLButtonElement>('[data-testid="timeline-toggle"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const details = root.querySelector<HTMLDetailsElement>(
      '[data-testid="scenario-step-call-stack"]',
    )!;
    expect(details.open).toBe(true);

    // Wait for the lazily imported <vehicle-sil-timeline> element to register and render
    await customElements.whenDefined('vehicle-sil-timeline');
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(root.querySelector('[data-testid="timeline-readout"]')?.textContent).toContain(
        '選んだ手順: 2',
      );
    });

    // Jump button exists per step and focuses the clicked step
    const jump1 = root.querySelector<HTMLButtonElement>('[data-testid="scenario-step-jump-1"]')!;
    jump1.click();
    await fixture.whenStable();
    expect(root.querySelector('[data-testid="timeline-readout"]')?.textContent).toContain(
      '選んだ手順: 1',
    );

    // Rerun button emits rerun event
    root.querySelector<HTMLButtonElement>('[data-testid="scenario-rerun"]')?.click();
    expect(fixture.componentInstance.reruns).toBe(1);
  });

  it('displays distinct failed_line instead of step.line and 2-frame nested call_stack with paren filenames', async () => {
    fixture.componentInstance.scenario.set(
      scenario({
        file: 'scenarios/test (cold).yaml',
        name: 'cold check',
        status: 'failed',
        steps: [
          {
            index: 2,
            file: 'scenarios/templates/inner.yaml',
            line: 5,
            failed_line: 9,
            kind: 'expect',
            name: 'check pair',
            text: 'expect Body.level eq 5; Body.body.speed ge 999',
            status: 'failed',
            start_ms: 20,
            at_ms: 20,
            end_ms: null,
            code: 'scenario-failed',
            message: 'Body.body.speed ge 999 (line 9)',
            call_stack: [
              {
                file: 'scenarios/test (cold).yaml',
                line: 4,
                name: 'call outer',
                params: { target: 999 },
              },
              {
                file: 'scenarios/templates/outer (stage 1).yaml',
                line: 5,
                name: 'call inner',
                params: { min_speed: 999 },
              },
            ],
          },
        ],
      }),
    );
    await fixture.whenStable();

    const root = fixture.nativeElement as HTMLElement;
    const row = root.querySelector<HTMLTableRowElement>('[data-testid="scenario-step"]')!;
    expect(row.querySelector('.line')?.textContent?.trim()).toBe(
      'scenarios/templates/inner.yaml:9',
    );
    const stackText =
      root.querySelector('[data-testid="scenario-step-call-stack"]')?.textContent ?? '';
    expect(stackText).toContain('scenarios/test (cold).yaml:4');
    expect(stackText).toContain('scenarios/templates/outer (stage 1).yaml:5');
  });

  it('displays variant badge and 1-click failure tail rerun CTA when provided', async () => {
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[data-testid="scenario-variant"]')).toBeNull();
    expect(root.querySelector('[data-testid="rerun-with-tail"]')).toBeNull();

    fixture.componentInstance.variant.set('big');
    fixture.componentInstance.scenario.set(scenario({ status: 'failed' }));
    fixture.componentInstance.rerunAllowed.set(true);
    fixture.componentInstance.recordAfterFailRerunMs.set(500);
    await fixture.whenStable();

    expect(root.querySelector('[data-testid="scenario-variant"]')?.textContent).toContain('big');
    const tailBtn = root.querySelector<HTMLButtonElement>('[data-testid="rerun-with-tail"]');
    expect(tailBtn).not.toBeNull();
    expect(tailBtn?.textContent).toContain('+500 ms');
    tailBtn?.click();
    expect(fixture.componentInstance.tailReruns).toEqual([500]);

    // Hidden when scenario passed or rerunAllowed is null
    fixture.componentInstance.scenario.set(scenario({ status: 'passed' }));
    await fixture.whenStable();
    expect(root.querySelector('[data-testid="rerun-with-tail"]')).toBeNull();

    fixture.componentInstance.scenario.set(scenario({ status: 'failed' }));
    fixture.componentInstance.rerunAllowed.set(null);
    await fixture.whenStable();
    expect(root.querySelector('[data-testid="rerun-with-tail"]')).toBeNull();
  });

  it('keeps scenario table headers on a single line with white-space: nowrap', async () => {
    const fixture = TestBed.createComponent(Host);
    await fixture.whenStable();
    const headers = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLTableCellElement>(
        '[data-testid="scenario-steps"] th',
      ),
    ];
    expect(headers.length).toBeGreaterThanOrEqual(4);
    for (const th of headers) {
      expect(getComputedStyle(th).whiteSpace).toBe('nowrap');
    }
  });
});

@Component({
  imports: [ResultPanel],
  template: `<app-result-panel [result]="result()" [outcome]="outcome()" [variant]="variant()" />`,
})
class ResultHost {
  readonly variant = signal<string | null>(null);
  readonly result = signal<RunResult>({
    file: 'simulation.yaml',
    result: 'failed',
    end: 'ended',
    ok: false,
    message: 'scenario failed',
    errors: 1,
    warnings: 0,
    notes: 0,
    simulation: 'ended',
    interrupted_by: null,
    timing: null,
    participants: [],
    findings: [],
    check: null,
    scenario: {
      file: 'scenarios/test (cold).yaml',
      name: 'cold check',
      status: 'failed',
      over_at_ms: 20,
      end_ms: null,
      steps: [
        {
          index: 2,
          file: 'scenarios/templates/inner.yaml',
          line: 5,
          failed_line: 9,
          kind: 'expect',
          name: 'check pair',
          text: 'expect Body.level eq 5; Body.body.speed ge 999',
          status: 'failed',
          start_ms: 20,
          at_ms: 20,
          end_ms: null,
          code: 'scenario-failed',
          message: 'Body.body.speed ge 999 (line 9)',
          call_stack: [
            {
              file: 'scenarios/test (cold).yaml',
              line: 4,
              name: 'call outer',
              params: { target: 999 },
            },
            {
              file: 'scenarios/templates/outer (stage 1).yaml',
              line: 5,
              name: 'call inner',
              params: { min_speed: 999 },
            },
          ],
        },
      ],
    },
  });
  readonly outcome = signal<FrontResult>({
    end: 'ended',
    scenario: 'failed',
    ok: false,
    message: 'scenario failed',
  });
}

describe('ResultPanel', () => {
  it('shows distinct failed_line and nested call_stack with paren filenames on failed step summary', async () => {
    await TestBed.configureTestingModule({ imports: [ResultHost] }).compileComponents();
    const fixture = TestBed.createComponent(ResultHost);
    fixture.detectChanges();
    await fixture.whenStable();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('scenarios/templates/inner.yaml:9');
    expect(text).not.toContain('scenarios/templates/inner.yaml:5');
    expect(text).toContain('scenarios/test (cold).yaml:4');
    expect(text).toContain('scenarios/templates/outer (stage 1).yaml:5');
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="result-variant"]'),
    ).toBeNull();

    fixture.componentInstance.variant.set('small');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="result-variant"]')
        ?.textContent,
    ).toContain('small');
  });
});
