import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import type { FrontResult, ScenarioStep } from '@vehicle-sil/gui-client';
import type { ScenarioView } from '@vehicle-sil/gui-client/low';
import type { RunResult } from '@vehicle-sil/gui-client/protocol';
import { mockRunInputLifetime } from '../testing/run-input-lifetime-mock';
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

/** 既定は、シナリオ自身のファイルの、通った `set` の手順。差分だけ書く。 */
function step(extra: Partial<ScenarioStep> = {}): ScenarioStep {
  return {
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
    ...extra,
  };
}

/** 別ファイルの雛形から呼ばれ、失敗した行が手順の行と違い、呼び出し元が 2 段ある（ファイル名に括弧）。 */
const NESTED_FAILED_STEP = step({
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
    { file: 'scenarios/test (cold).yaml', line: 4, name: 'call outer', params: { target: 999 } },
    {
      file: 'scenarios/templates/outer (stage 1).yaml',
      line: 5,
      name: 'call inner',
      params: { min_speed: 999 },
    },
  ],
});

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
}

describe('ScenarioPanel', () => {
  let fixture: ComponentFixture<Host>;
  const host = () => fixture.componentInstance;
  const root = () => fixture.nativeElement as HTMLElement;
  const tid = <T extends HTMLElement = HTMLElement>(id: string) =>
    root().querySelector<T>(`[data-testid="${id}"]`);
  const link = () => tid<HTMLAnchorElement>('scenario-timeline');
  const handover = () => tid('scenario-handover');

  beforeEach(async () => {
    TestBed.configureTestingModule({ providers: [mockRunInputLifetime()] });
    fixture = TestBed.createComponent(Host);
    await fixture.whenStable();
  });

  it('links the timeline page once the run has left a timeline file, in a new tab with the opener', async () => {
    expect(link()).toBeNull();
    host().scenario.set(scenario({ status: 'failed' }));
    host().timelineUrl.set('api/timeline/3');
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
    host().scenario.set(scenario({ status: 'passed' }));
    host().timelineUrl.set('api/timeline/7');
    host().initialCursor.set(40);
    await fixture.whenStable();
    expect(tid('timeline-toggle')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('shows the handover badge only for an active non-crashed passed handover run', async () => {
    expect(handover()).toBeNull();

    host().running.set(true);
    host().paused.set(true);
    host().scenario.set(scenario({ status: 'passed', handedOver: true, overAtMs: 500 }));
    await fixture.whenStable();
    expect(handover()?.textContent).toContain('500 ms');
    expect(handover()?.textContent).toContain('一時停止しています');

    // Resumed after handover
    host().paused.set(false);
    await fixture.whenStable();
    expect(handover()?.textContent).toContain('500 ms');
    expect(handover()?.textContent).toContain('引き継ぎました');

    // Hidden when crashed, ended (running=false), or failed/incomplete/non-handedOver
    host().crashed.set(true);
    await fixture.whenStable();
    expect(handover()).toBeNull();

    host().crashed.set(false);
    host().running.set(false);
    await fixture.whenStable();
    expect(handover()).toBeNull();

    host().running.set(true);
    for (const bad of [
      { status: 'failed' as const, handedOver: true },
      { status: 'incomplete' as const, handedOver: true },
      { status: 'passed' as const, handedOver: false },
    ]) {
      host().scenario.set(scenario({ ...bad, overAtMs: 500 }));
      await fixture.whenStable();
      expect(handover()).toBeNull();
    }
  });

  it('renders template file:line provenance, step name, call_stack, case, and skipped state', async () => {
    host().scenario.set(
      scenario({
        file: 'scenarios/cases.yaml',
        name: 'load cases',
        case: '定格',
        status: 'failed',
        steps: [
          step({ line: 12 }),
          step({
            index: 2,
            file: 'scenarios/templates/check.yaml',
            line: 22,
            kind: 'expect',
            name: '定格: speed check',
            status: 'failed',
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
          }),
          step({
            index: 3,
            file: null,
            line: null,
            kind: 'expect',
            status: 'skipped',
            start_ms: null,
            at_ms: null,
            end_ms: null,
            code: 'scenario-skipped',
            message: 'absent variable',
          }),
        ],
      }),
    );
    await fixture.whenStable();

    const nameSpan = root().querySelector('.file > span:not(.case):not(.variant-badge)');
    expect(nameSpan?.textContent).toBe('（load cases）');
    expect(nameSpan?.querySelector('span[lang="en"]')?.textContent).toBe('load cases');
    expect(tid('scenario-case')?.textContent).toContain('定格');

    const rows = root().querySelectorAll<HTMLTableRowElement>('[data-testid="scenario-step"]');
    expect(rows.length).toBe(3);
    const lineOf = (i: number) => rows[i]?.querySelector('.line')?.textContent?.trim();
    const inRow = (i: number, id: string) => rows[i]?.querySelector(`[data-testid="${id}"]`);

    // Same file as root scenario -> line number only, no step name or call stack
    expect(lineOf(0)).toBe('12');
    expect(inRow(0, 'scenario-step-name')).toBeNull();
    expect(inRow(0, 'scenario-step-call-stack')).toBeNull();

    // Template file -> file:line, step name, and call_stack summary
    expect(lineOf(1)).toBe('scenarios/templates/check.yaml:22');
    expect(inRow(1, 'scenario-step-name')?.textContent).toBe('定格: speed check');
    const stack = inRow(1, 'scenario-step-call-stack')?.textContent;
    expect(stack).toContain('scenarios/cases.yaml:31');
    expect(stack).toContain('run load check');
    expect(stack).toContain('throttle=50');

    // Null line -> em-dash, skipped state -> localized label
    expect(lineOf(2)).toBe('—');
    expect(rows[2]?.querySelector('.state')?.textContent).toContain('飛ばした');
  });

  it('renders every one of 500+ steps, with long provenance strings, and the last one skipped', async () => {
    const longFile = `scenarios/templates/${'nested_'.repeat(20)}step.yaml`;
    const longName = `手順_${'長い名前_'.repeat(20)}`;
    const steps = Array.from({ length: 520 }, (_, i) =>
      step({
        index: i + 1,
        file: i % 2 === 0 ? longFile : 'scenarios/large.yaml',
        line: i + 10,
        name: i === 0 ? longName : `step ${i + 1}`,
        status: i === 519 ? 'skipped' : 'passed',
        call_stack:
          i === 0
            ? [
                {
                  file: 'scenarios/large.yaml',
                  line: 5,
                  name: 'call',
                  params: { p: 'x'.repeat(80) },
                },
              ]
            : null,
      }),
    );
    host().scenario.set(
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

    const rows = root().querySelectorAll<HTMLTableRowElement>('[data-testid="scenario-step"]');
    expect(rows.length).toBe(520);
    expect(rows[0]?.querySelector('.line')?.textContent?.trim()).toBe(`${longFile}:10`);
    expect(rows[0]?.querySelector('[data-testid="scenario-step-name"]')?.textContent).toBe(
      longName,
    );
    expect(rows[519]?.querySelector('.state')?.textContent).toContain('飛ばした');
  });

  it('auto-expands timeline to failed step, jumps to clicked step, and renders params', async () => {
    host().timelineUrl.set('api/timeline/9');
    host().scenario.set(
      scenario({
        case: '定格',
        params: [
          { name: 'target_throttle', value: 50, from: 'case' },
          { name: 'min_speed', value: 2500, from: 'request_file' },
        ],
        status: 'failed',
        steps: [
          step(),
          step({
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
          }),
        ],
      }),
    );
    await fixture.whenStable();

    expect(tid('scenario-params')?.textContent).toContain('min_speed');
    expect(tid('scenario-params')?.textContent).toContain('上書き');
    expect(tid('timeline-toggle')?.getAttribute('aria-expanded')).toBe('true');
    expect(tid<HTMLDetailsElement>('scenario-step-call-stack')?.open).toBe(true);

    // Wait for the lazily imported <vehicle-sil-timeline> element to register and render
    await customElements.whenDefined('vehicle-sil-timeline');
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(tid('timeline-readout')?.textContent).toContain('選んだ手順: 2');
    });

    // Jump button exists per step and focuses the clicked step
    tid('scenario-step-jump-1')!.click();
    await fixture.whenStable();
    expect(tid('timeline-readout')?.textContent).toContain('選んだ手順: 1');

    expect(tid('scenario-rerun')).toBeNull();
  });

  it('displays distinct failed_line instead of step.line and 2-frame nested call_stack with paren filenames', async () => {
    host().scenario.set(
      scenario({
        file: 'scenarios/test (cold).yaml',
        name: 'cold check',
        status: 'failed',
        steps: [NESTED_FAILED_STEP],
      }),
    );
    await fixture.whenStable();

    expect(tid('scenario-step')?.querySelector('.line')?.textContent?.trim()).toBe(
      'scenarios/templates/inner.yaml:9',
    );
    const stackText = tid('scenario-step-call-stack')?.textContent ?? '';
    expect(stackText).toContain('scenarios/test (cold).yaml:4');
    expect(stackText).toContain('scenarios/templates/outer (stage 1).yaml:5');
  });

  it('displays the variant without a separate rerun action', async () => {
    host().variant.set('big');
    host().scenario.set(scenario({ status: 'failed' }));
    await fixture.whenStable();
    expect(tid('scenario-variant')?.textContent).toContain('big');
    expect(tid('rerun-with-tail')).toBeNull();
  });

  it('keeps scenario table headers on a single line with white-space: nowrap', () => {
    const headers = [
      ...root().querySelectorAll<HTMLTableCellElement>('[data-testid="scenario-steps"] th'),
    ];
    expect(headers.length).toBeGreaterThanOrEqual(4);
    for (const th of headers) {
      expect(getComputedStyle(th).whiteSpace).toBe('nowrap');
    }
  });

  it('renders promoted step failure details and CAN evidence in scenario step rows', async () => {
    host().scenario.set(
      scenario({
        file: 'scenarios/can.yaml',
        name: 'can check',
        status: 'failed',
        steps: [
          step({
            index: 1,
            file: 'scenarios/can.yaml',
            line: 5,
            kind: 'expect_can',
            text: 'expect_can CAN1 0x123',
            status: 'passed',
            can_evidence: {
              network: 'CAN1',
              kind: 'raw',
              can_id: 0x123,
              extended: false,
              matched_count: 1,
              signals: [],
            },
          }),
          step({
            index: 2,
            file: 'scenarios/can.yaml',
            line: 10,
            kind: 'expect',
            text: 'expect Dashboard.speed ge 1500',
            status: 'failed',
            code: 'scenario-failed',
            message: 'actual 1200',
            failure: {
              at_ms: 150,
              code: 'scenario-failed',
              conditions: [
                {
                  variable: 'Dashboard.speed',
                  expected: [{ op: 'ge', value: 1500, tolerance: null }],
                  actual: 1200,
                  sample_ms: 150,
                },
              ],
              writes: [
                {
                  variable: 'Engine.throttle',
                  at_ms: 50,
                  value: 50,
                  applied: false,
                  reason: 'late',
                },
              ],
            },
            can_evidence: {
              network: 'CAN1',
              kind: 'j1939',
              message: 'EEC1',
              pgn: 61444,
              matched_count: 0,
              signals: [
                {
                  name: 'EngineSpeed',
                  expected: '>= 1500',
                  actual: '1200',
                  state: 'ok',
                  matched: false,
                },
              ],
            },
          }),
        ],
      }),
    );
    await fixture.whenStable();

    const rows = root().querySelectorAll<HTMLTableRowElement>('[data-testid="scenario-step"]');
    expect(rows.length).toBe(2);

    // Passed expect_can step has collapsed CAN evidence and no failure details
    expect(rows[0].querySelector('[data-testid="scenario-step-failure-conditions"]')).toBeNull();
    const passCan = rows[0].querySelector<HTMLDetailsElement>(
      '[data-testid="scenario-step-can-evidence"]',
    );
    expect(passCan).not.toBeNull();
    expect(passCan?.open).toBe(false);
    expect(passCan?.textContent).toContain('ID 0x123');

    // Failed step opens failure conditions, writes, and CAN evidence
    const failConds = rows[1].querySelector<HTMLDetailsElement>(
      '[data-testid="scenario-step-failure-conditions"]',
    );
    expect(failConds?.open).toBe(true);
    expect(failConds?.textContent).toContain('Dashboard.speed');
    expect(failConds?.textContent).toContain('>= 1500');

    const failWrites = rows[1].querySelector<HTMLDetailsElement>(
      '[data-testid="scenario-step-failure-writes"]',
    );
    expect(failWrites?.open).toBe(true);
    expect(failWrites?.textContent).toContain('Engine.throttle = 50 @ 50 ms');

    const failCan = rows[1].querySelector<HTMLDetailsElement>(
      '[data-testid="scenario-step-can-evidence"]',
    );
    expect(failCan?.open).toBe(true);
    expect(failCan?.textContent).toContain('0');
    expect(failCan?.textContent).toContain('EngineSpeed: expected >= 1500, actual 1200 (ok)');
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
      steps: [NESTED_FAILED_STEP],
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
