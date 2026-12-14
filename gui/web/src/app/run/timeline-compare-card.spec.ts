import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import {
  TimelineDiffResult,
  TimelineDocument,
  VehicleSilTimelineElement,
  VehicleSilTimelineLoadDetail,
  diffTimelines,
  earliestDivergenceMs,
} from '@vehicle-sil/gui-client/timeline';
import { vi } from 'vitest';
import { TimelineSourceToken } from '../core/timeline-compare-store';
import { TimelineCompareCard } from './timeline-compare-card';

function baseDoc(overrides: Partial<TimelineDocument> = {}): TimelineDocument {
  return {
    vehicle_sil_timeline: 3,
    recorded_to_ms: 200,
    scenario: {
      name: 'brake-check',
      file: 'scenarios/brake.yaml',
      status: 'passed',
      over_at_ms: 200,
    },
    variables: [
      {
        name: 'ADAS.aeb.active',
        participant: 'ADAS',
        type: 'bool',
        causality: 'input',
        unit: '',
        written: true,
        watched: false,
        recorded: false,
      },
      {
        name: 'Brake.hyd.pressure',
        participant: 'Brake',
        type: 'real',
        causality: 'output',
        unit: 'bar',
        written: false,
        watched: true,
        recorded: true,
      },
    ],
    steps: [
      {
        index: 1,
        kind: 'expect',
        status: 'passed',
        at_ms: 100,
        text: 'expect Brake.hyd.pressure ge 80',
      },
    ],
    series: [
      {
        variable: 'ADAS.aeb.active',
        source: 'written',
        points: [
          [0, false],
          [50, true],
        ],
      },
      {
        variable: 'Brake.hyd.pressure',
        source: 'sampled',
        points: [
          [0, 0],
          [100, 90],
          [200, 90],
        ],
      },
    ],
    events: [],
    can_frames: [],
    faults: [],
    ...overrides,
  };
}

function makeLoadDetail(): VehicleSilTimelineLoadDetail {
  const variable = (
    name: string,
    extra: Partial<VehicleSilTimelineLoadDetail['variables'][number]>,
  ) => ({
    name,
    participant: name.split('.')[0]!,
    type: 'real',
    causality: 'output',
    unit: '',
    written: false,
    watched: true,
    recorded: false,
    failing: false,
    relatedToFailure: false,
    changedNearFailure: false,
    ...extra,
  });
  return {
    file: 'after.timeline.json',
    manual: false,
    scenario: 'brake-check',
    status: 'failed',
    start: 0,
    end: 200,
    recordedTo: 200,
    stepCount: 1,
    eventCount: 0,
    eventsRecording: 'unknown',
    canFrameCount: 2,
    canLog: null,
    failure: null,
    variables: [
      variable('ADAS.aeb.active', {
        type: 'bool',
        causality: 'input',
        written: true,
        watched: false,
      }),
      variable('Brake.hyd.pressure', {
        unit: 'bar',
        recorded: true,
        failing: true,
        relatedToFailure: true,
        changedNearFailure: true,
      }),
    ],
  };
}

type DocStep = TimelineDocument['steps'][number];

const SCENARIO_FILE = 'scenarios/brake.yaml';

/** 失敗した `expect` の 1 手順。`Brake.hyd.pressure ge 80` が `actual` で外れ、書き込みと CAN の証拠が付く。 */
function failedExpect(o: {
  at: number;
  actual: number;
  writes: NonNullable<DocStep['failure']>['writes'];
  write?: number;
  can: NonNullable<DocStep['can_evidence']>;
}): DocStep {
  return {
    index: 1,
    kind: 'expect',
    status: 'failed',
    at_ms: o.at,
    code: 'condition-unmet',
    text: 'expect Brake.hyd.pressure ge 80',
    failure: {
      at_ms: o.at,
      code: 'condition-unmet',
      ...(o.write === undefined ? {} : { write: o.write }),
      conditions: [
        {
          condition: 0,
          variable: 'Brake.hyd.pressure',
          expected: [{ op: 'ge', value: 80 }],
          actual: o.actual,
          sample_ms: o.at,
        },
      ],
      writes: o.writes,
    },
    can_evidence: o.can,
  };
}

/** `Brake.hyd.pressure` の標本だけの系列（0 ms で 0 または `first`、100 ms 以降は `level`）。 */
const pressureSeries = (level: number, first = 0, to = 200): TimelineDocument['series'] => [
  {
    variable: 'Brake.hyd.pressure',
    source: 'sampled',
    points: [[0, first], [100, level], ...(to > 100 ? [[to, level] as [number, number]] : [])],
  },
];

@Component({
  imports: [TimelineCompareCard],
  template: `<app-timeline-compare-card
    [afterToken]="afterToken()"
    [beforeToken]="beforeToken()"
    [afterServerUrl]="afterServerUrl()"
    [beforeServerUrl]="beforeServerUrl()"
    [afterLabel]="'after (#2)'"
    [beforeLabel]="'before (#1)'"
    [afterDoc]="afterDoc()"
    [beforeDoc]="beforeDoc()"
    [diff]="diff()"
    [divergenceAt]="divergenceAt()"
  />`,
})
class Host {
  readonly afterToken = signal<TimelineSourceToken | null>('api/timeline/2');
  readonly beforeToken = signal<TimelineSourceToken | null>('api/timeline/1');
  readonly afterServerUrl = signal<string | null>('api/timeline/2');
  readonly beforeServerUrl = signal<string | null>('api/timeline/1');
  readonly afterDoc = signal<TimelineDocument | null>(null);
  readonly beforeDoc = signal<TimelineDocument | null>(null);
  readonly diff = signal<TimelineDiffResult | null>(null);
  readonly divergenceAt = signal<number | null>(null);
}

describe('TimelineCompareCard', () => {
  let fixture: ComponentFixture<Host>;
  let router: Router;
  const root = () => fixture.nativeElement as HTMLElement;
  const timelineEl = () =>
    root().querySelector<VehicleSilTimelineElement>('[data-testid="timeline-element"]');

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [Host],
      providers: [provideRouter([])],
    }).compileComponents();
    router = TestBed.inject(Router);
    fixture = TestBed.createComponent(Host);
    await customElements.whenDefined('vehicle-sil-timeline');
  });

  function setPair(before: TimelineDocument, after: TimelineDocument): void {
    const d = diffTimelines(before, after);
    fixture.componentInstance.beforeDoc.set(before);
    fixture.componentInstance.afterDoc.set(after);
    fixture.componentInstance.diff.set(d);
    fixture.componentInstance.divergenceAt.set(earliestDivergenceMs(d));
    fixture.detectChanges();
  }

  it('shows green identical badge when runs match completely and passes data directly without setting src', async () => {
    const doc = baseDoc();
    setPair(doc, baseDoc());
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(timelineEl()).not.toBeNull();
    });

    expect(root().querySelector('[data-testid="compare-identical-badge"]')?.textContent).toContain(
      '200 ms',
    );
    // Data mode binds [data] / [compareData] directly and leaves src empty (zero duplicate HTTP fetch)
    expect(timelineEl()!.src).toBe('');
    expect(timelineEl()!.data).toBe(fixture.componentInstance.afterDoc());
    expect(timelineEl()!.compareData).toBe(fixture.componentInstance.beforeDoc());
  });

  it('renders Step Evidence diffs, jumps to diverged signals while clearing hidden/preset/search filters, and forwards compare/local:* /can navigation', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const scenario = (failedAt: number, code: string) => ({
      name: 'brake-check',
      file: SCENARIO_FILE,
      status: 'failed' as const,
      over_at_ms: 200,
      failed_at_ms: failedAt,
      code,
    });
    const j1939 = { network: 'CAN1', kind: 'j1939' as const, pgn: 0xf004, sa: 0x0b };
    const brakePressureSignal = (actual: string) => [
      { name: 'BrakePressure', expected: '>= 80', actual, state: 'ok' as const, matched: false },
    ];
    const before = baseDoc({
      scenario: scenario(150, 'step-timeout'),
      steps: [
        failedExpect({
          at: 100,
          actual: 60,
          write: 0,
          writes: [{ variable: 'ADAS.aeb.active', at_ms: 50, value: true, applied: true }],
          can: {
            ...j1939,
            at_ms: 100,
            observable_at_ms: 95,
            matched_count: 1,
            signals: brakePressureSignal('60'),
          },
        }),
      ],
      events: [{ at_ms: 110, participant: 'Brake', level: 'warning', text: 'low pressure' }],
      can_frames: [
        {
          at_ms: 95,
          network: 'CAN1',
          id: 0x18f0040b,
          extended: true,
          dlc: 8,
          data: '0102030405060708',
        },
      ],
    });
    const after = baseDoc({
      scenario: scenario(160, 'write-rejected'),
      steps: [
        failedExpect({
          at: 120,
          actual: 45,
          write: 1,
          writes: [
            { variable: 'ADAS.aeb.active', at_ms: 55, value: true, applied: false, reason: 'late' },
            { variable: 'Brake.hyd.pressure', at_ms: 60, value: 45, applied: true },
          ],
          can: {
            ...j1939,
            at_ms: 120,
            observable_at_ms: 115,
            matched_count: 0,
            signals: brakePressureSignal('45'),
          },
        }),
      ],
      series: [baseDoc().series[0]!, ...pressureSeries(45)],
      events: [],
      can_frames: [],
    });

    setPair(before, after);
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(timelineEl()).not.toBeNull();
    });

    // Step Evidence sections are rendered
    expect(
      root().querySelector('[data-testid="compare-earliest-divergence"]')?.textContent,
    ).toContain('50 ms');
    expect(
      root().querySelector('[data-testid="compare-scenario-failure-diff"]')?.textContent,
    ).toContain('step-timeout');
    expect(root().querySelector('[data-testid="compare-step-failure-write"]')).not.toBeNull();
    expect(
      root().querySelector('[data-testid="compare-step-condition-diff"]')?.textContent,
    ).toContain('60 → 45');
    expect(root().querySelector('[data-testid="compare-step-write-diff"]')?.textContent).toContain(
      'late',
    );
    expect(
      root().querySelector('[data-testid="compare-step-can-evidence-diff"]')?.textContent,
    ).toContain('PGN 0xF004');
    expect(root().querySelector('[data-testid="compare-event-diffs"]')).not.toBeNull();
    expect(root().querySelector('[data-testid="compare-can-diffs"]')).not.toBeNull();

    // Server CAN jump buttons work with divergenceAt timestamp
    const beforeCanBtn = root().querySelector<HTMLButtonElement>(
      '[data-testid="compare-open-can-before"]',
    )!;
    const afterCanBtn = root().querySelector<HTMLButtonElement>(
      '[data-testid="compare-open-can-after"]',
    )!;
    expect(beforeCanBtn.disabled).toBe(false);
    expect(afterCanBtn.disabled).toBe(false);
    beforeCanBtn.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/1',
        compare: 'api/timeline/2',
        compareRole: 'before',
        at: 50,
      },
    });
    afterCanBtn.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/2',
        compare: 'api/timeline/1',
        compareRole: 'after',
        at: 50,
      },
    });

    // Simulate TimelineView loaded with filters hiding Brake.hyd.pressure (preset=inputs, search='ADAS', hidden var & participant)
    const el = timelineEl()!;
    el.dispatchEvent(new CustomEvent('load', { detail: makeLoadDetail() }));
    fixture.detectChanges();

    root().querySelector<HTMLButtonElement>('[data-testid="timeline-preset-inputs"]')!.click();
    const search = root().querySelector<HTMLInputElement>(
      '[data-testid="timeline-signal-search"]',
    )!;
    search.value = 'ADAS';
    search.dispatchEvent(new Event('input'));
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-participant-Brake"]')!.click();
    el.dispatchEvent(
      new CustomEvent('variablehide', {
        detail: { variable: 'Brake.hyd.pressure' },
        bubbles: true,
        cancelable: true,
      }),
    );
    fixture.detectChanges();
    expect(el.variables).toEqual(['ADAS.aeb.active']);

    // Clicking the diverged variable clears all blocking filters, zooms around 100 ms, and pins cursor
    const pinSpy = vi.spyOn(el, 'pinCursor').mockReturnValue(true);
    const varJumpBtn = root().querySelector<HTMLButtonElement>(
      '[data-testid="compare-var-jump"][data-variable="Brake.hyd.pressure"]',
    )!;
    varJumpBtn.click();
    fixture.detectChanges();

    expect(
      root().querySelector('[data-testid="timeline-preset-all"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(search.value).toBe('');
    expect(root().querySelector('[data-testid="timeline-hidden-strip"]')).toBeNull();
    expect(el.variables).toBeNull();
    expect(el.from).toBe(80);
    expect(el.to).toBe(120);
    expect(pinSpy).toHaveBeenCalledWith(100);

    // Replacing data() resets sticky el.from / el.to back to null
    fixture.componentInstance.afterDoc.set(baseDoc({ recorded_to_ms: 250 }));
    fixture.detectChanges();
    expect(el.from).toBeNull();
    expect(el.to).toBeNull();

    // Local slots enable /can buttons with compare/compareRole and keep element src empty (zero GET /local:*)
    fixture.componentInstance.beforeToken.set('local:before');
    fixture.componentInstance.beforeServerUrl.set(null);
    fixture.componentInstance.afterToken.set('local:after');
    fixture.componentInstance.afterServerUrl.set(null);
    fixture.detectChanges();
    expect(el.src).toBe('');
    expect(beforeCanBtn.disabled).toBe(false);
    expect(afterCanBtn.disabled).toBe(false);
    beforeCanBtn.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'local:before',
        compare: 'local:after',
        compareRole: 'before',
        at: 50,
      },
    });
    afterCanBtn.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'after',
        at: 50,
      },
    });
  });

  it('renders non-timed diff reasons cleanly without "null ms" when divergenceAt is null', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const before = baseDoc({ recorded_to_ms: 100, series: pressureSeries(90, 0, 100) });
    const after = baseDoc({ recorded_to_ms: 200, series: pressureSeries(90) });
    setPair(before, after);
    await fixture.whenStable();

    expect(root().querySelector('[data-testid="compare-divergence-header"]')).toBeNull();
    const nonTimed = root().querySelector('[data-testid="compare-non-timed-diff"]')!;
    expect(nonTimed).not.toBeNull();
    expect(nonTimed.textContent).not.toContain('null ms');
    expect(nonTimed.textContent).toContain('100');
    expect(nonTimed.textContent).toContain('200');

    // CAN buttons navigate without ?at= while preserving compare and compareRole
    root().querySelector<HTMLButtonElement>('[data-testid="compare-open-can-after"]')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/2',
        compare: 'api/timeline/1',
        compareRole: 'after',
      },
    });
    root().querySelector<HTMLButtonElement>('[data-testid="compare-open-can-before"]')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/1',
        compare: 'api/timeline/2',
        compareRole: 'before',
      },
    });
  });

  it('renders 0 ms (Step 0) divergence header and all 0 ms jump buttons without treating 0 as falsy', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const scenario = (code: string) => ({
      name: 'step0-check',
      file: 'scenarios/step0.yaml',
      status: 'failed' as const,
      over_at_ms: 100,
      failed_at_ms: 0,
      code,
    });
    const rawCan = {
      network: 'CAN1',
      kind: 'raw' as const,
      can_id: 0x123,
      at_ms: 0,
      observable_at_ms: 0,
    };
    const before = baseDoc({
      scenario: scenario('before-step0'),
      steps: [
        failedExpect({
          at: 0,
          actual: 10,
          writes: [{ variable: 'ADAS.aeb.active', at_ms: 0, value: false, applied: true }],
          can: { ...rawCan, matched_count: 1, signals: [] },
        }),
      ],
      series: pressureSeries(10, 10, 100),
      faults: [
        {
          index: 0,
          placement: 'can_bus_simulator',
          network: 'CAN1',
          network_kind: 'can',
          participant: 'Brake',
          direction: 'rx',
          requested_start_ms: 0,
          requested_end_ms: 50,
          effective_start_ms: 0,
          effective_end_ms: 50,
          end_reason: 'requested_end',
          matched_controllers: 1,
        },
      ],
      events: [{ at_ms: 0, participant: 'Brake', level: 'warning', text: 'step0 warn' }],
      can_frames: [{ at_ms: 0, network: 'CAN1', id: 0x123, extended: false, dlc: 1, data: '01' }],
    });
    const after = baseDoc({
      scenario: scenario('after-step0'),
      steps: [
        failedExpect({
          at: 0,
          actual: 20,
          writes: [
            { variable: 'ADAS.aeb.active', at_ms: 0, value: true, applied: false, reason: 'late' },
          ],
          can: { ...rawCan, matched_count: 0, signals: [] },
        }),
      ],
      series: pressureSeries(20, 20, 100),
      faults: [],
      events: [],
      can_frames: [],
    });

    setPair(before, after);
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(timelineEl()).not.toBeNull();
    });

    expect(fixture.componentInstance.divergenceAt()).toBe(0);
    expect(root().querySelector('[data-testid="compare-non-timed-diff"]')).toBeNull();
    expect(root().querySelector('[data-testid="compare-divergence-header"]')).not.toBeNull();
    expect(
      root().querySelector('[data-testid="compare-earliest-divergence"]')?.textContent,
    ).toContain('0 ms');

    // All 7 zero-ms jump buttons must render cleanly
    for (const id of [
      'compare-scenario-failure-jump',
      'compare-condition-jump',
      'compare-write-jump',
      'compare-can-evidence-jump',
      'compare-fault-jump',
      'compare-event-jump',
      'compare-can-jump',
    ]) {
      const btn = root().querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
      expect(btn, `expected ${id} button for 0 ms`).not.toBeNull();
      expect(btn!.textContent).toContain('0 ms');
    }

    // CAN buttons pass at: 0 with compare and compareRole
    root().querySelector<HTMLButtonElement>('[data-testid="compare-open-can-before"]')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/1',
        compare: 'api/timeline/2',
        compareRole: 'before',
        at: 0,
      },
    });
    root().querySelector<HTMLButtonElement>('[data-testid="compare-open-can-after"]')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/2',
        compare: 'api/timeline/1',
        compareRole: 'after',
        at: 0,
      },
    });
  });

  it('T5: renders dedicated compare-availability-diffs independently of variable diffs and jumps on click', async () => {
    const before = baseDoc({
      variables: [
        {
          name: 'AuxEcu.aux.lever_pos',
          participant: 'AuxEcu',
          type: 'real',
          causality: 'output',
          unit: '',
          written: false,
          watched: true,
          recorded: true,
        },
      ],
      steps: [
        {
          index: 1,
          kind: 'expect',
          status: 'passed',
          at_ms: 200,
          text: 'expect AuxEcu.aux.lever_pos availability active',
        },
      ],
      series: [
        {
          variable: 'AuxEcu.aux.lever_pos',
          source: 'sampled',
          points: [[0, 0]],
          availability: [
            { at_ms: 0, state: 'unknown' },
            { at_ms: 20, state: 'active' },
          ],
        },
      ],
    });
    const after = baseDoc({
      variables: before.variables,
      steps: before.steps,
      series: [
        {
          variable: 'AuxEcu.aux.lever_pos',
          source: 'sampled',
          points: [[0, 0]],
          availability: [
            { at_ms: 0, state: 'unknown' },
            { at_ms: 40, state: 'inactive' },
            { at_ms: 120, state: 'active' },
          ],
        },
      ],
    });

    setPair(before, after);
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(timelineEl()).not.toBeNull();
    });

    // Step diffs and scalar variable diffs are empty, yet availability diffs section renders.
    expect(root().querySelector('[data-testid="compare-variable-diffs"]')).toBeNull();
    const availSection = root().querySelector('[data-testid="compare-availability-diffs"]');
    expect(availSection).not.toBeNull();
    expect(availSection!.textContent).toContain('AuxEcu.aux.lever_pos');
    expect(availSection!.textContent).toContain('20 ms: active → unknown');

    const jumpBtn = root().querySelector<HTMLButtonElement>(
      '[data-testid="compare-availability-jump"]',
    );
    expect(jumpBtn).not.toBeNull();
    const pinSpy = vi.spyOn(timelineEl()!, 'pinCursor');
    jumpBtn!.click();
    expect(pinSpy).toHaveBeenCalledWith(20);
  });

  it('renders availability conditionDiffs fields and uses availabilityMs fallback for jump button', async () => {
    const before = baseDoc({
      scenario: {
        name: 'avail-cond',
        file: 's.yaml',
        status: 'failed',
        over_at_ms: 100,
        failed_at_ms: 100,
      },
      steps: [
        {
          index: 1,
          kind: 'expect',
          status: 'failed',
          at_ms: 100,
          code: 'scenario-failed',
          text: 'expect AuxEcu.aux.lever_pos availability active',
          failure: {
            at_ms: 100,
            code: 'scenario-failed',
            conditions: [
              {
                condition: 0,
                variable: 'AuxEcu.aux.lever_pos',
                expected: [],
                actual: null,
                sample_ms: null,
                expected_availability: 'active',
                actual_availability: 'unknown',
                availability_ms: 35,
                availability_since_ms: 10,
                availability_reason: 'mismatch',
              },
            ],
            writes: [],
            write: null,
          },
        },
      ],
      series: [],
    });
    const after = baseDoc({
      scenario: before.scenario,
      steps: [
        {
          ...before.steps[0],
          failure: {
            at_ms: 100,
            code: 'scenario-failed',
            conditions: [
              {
                condition: 0,
                variable: 'AuxEcu.aux.lever_pos',
                expected: [],
                actual: null,
                sample_ms: null,
                expected_availability: 'active',
                actual_availability: 'inactive',
                availability_ms: 45,
                availability_since_ms: 45,
                availability_reason: 'mismatch',
              },
            ],
            writes: [],
            write: null,
          },
        },
      ],
      series: [],
    });

    setPair(before, after);
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(timelineEl()).not.toBeNull();
    });

    const availRow = root().querySelector('[data-testid="compare-condition-availability"]');
    expect(availRow).not.toBeNull();
    expect(availRow!.textContent).toContain('unknown → inactive');
    expect(availRow!.textContent).toContain('35 ms →');
    expect(availRow!.textContent).toContain('45 ms');

    const condJump = root().querySelector<HTMLButtonElement>(
      '[data-testid="compare-condition-jump"]',
    );
    expect(condJump).not.toBeNull();
    expect(condJump!.textContent).toContain('45 ms');
  });

  it('renders last observed values when unknown at comparison end and paired before/after text for changed steps (single-sided for added/removed)', async () => {
    const rxVar = {
      name: 'Pump.can.Hydraulics_CAN.rx_count',
      participant: 'Pump',
      type: 'integer',
      causality: 'output',
      unit: '',
      written: false,
      watched: false,
      recorded: true,
    };
    const before = baseDoc({
      recorded_to_ms: 6000,
      variables: [rxVar],
      steps: [
        {
          index: 2,
          kind: 'set',
          status: 'passed',
          at_ms: 4000,
          text: 'set Aux.valve = false',
        },
        {
          index: 3,
          kind: 'set',
          status: 'passed',
          at_ms: 5000,
          text: 'set Operator.operator.lever_demand = 0',
        },
      ],
      series: [
        {
          variable: 'Pump.can.Hydraulics_CAN.rx_count',
          source: 'sampled',
          last_ms: 5980,
          points: [
            [0, 0],
            [2500, 100],
            [5980, 150],
          ],
        },
      ],
    });
    const after = baseDoc({
      recorded_to_ms: 6000,
      variables: [rxVar],
      steps: [
        {
          index: 3,
          kind: 'set',
          status: 'passed',
          at_ms: 2500,
          text: 'set Pump.ecu.bus.Hydraulics_CAN.rx = false',
        },
        {
          index: 4,
          kind: 'expect',
          status: 'passed',
          at_ms: 5500,
          text: 'expect Pump.pressure ge 50',
        },
      ],
      series: [
        {
          variable: 'Pump.can.Hydraulics_CAN.rx_count',
          source: 'sampled',
          last_ms: 5980,
          points: [
            [0, 0],
            [2500, 100],
            [5980, 125],
          ],
        },
      ],
    });

    setPair(before, after);
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(timelineEl()).not.toBeNull();
    });

    // Example A: variable unknown at 6000 ms displays last observed values at 5980 ms
    const lastSpan = root().querySelector('[data-testid="compare-var-last"]');
    expect(lastSpan).not.toBeNull();
    expect(lastSpan!.textContent).toContain('last: 150@5980 ms → 125@5980 ms');
    expect(lastSpan!.textContent).not.toContain('6000');

    // Example B: changed step #3 shows paired Before and After rows with timestamps and action text
    const step3 = root().querySelector(
      '[data-testid="compare-step-diff-item"][data-step-index="3"]',
    );
    expect(step3).not.toBeNull();
    expect(step3!.querySelector('[data-testid="compare-step-before"]')?.textContent).toContain(
      'Before (5000 ms):',
    );
    expect(step3!.querySelector('[data-testid="compare-step-before"]')?.textContent).toContain(
      'set Operator.operator.lever_demand = 0',
    );
    expect(step3!.querySelector('[data-testid="compare-step-after"]')?.textContent).toContain(
      'After (2500 ms):',
    );
    expect(step3!.querySelector('[data-testid="compare-step-after"]')?.textContent).toContain(
      'set Pump.ecu.bus.Hydraulics_CAN.rx = false',
    );
    // Head must not attach only After's text with detached timestamps
    const step3Head = step3!.querySelector('.step-diff-head')!.textContent!;
    expect(step3Head).not.toContain('Hydraulics_CAN.rx');
    expect(step3Head).not.toContain('5000 ms → 2500 ms');

    // Single-sided display for removed (#2) and added (#4) steps
    const step2 = root().querySelector(
      '[data-testid="compare-step-diff-item"][data-step-index="2"]',
    );
    expect(step2).not.toBeNull();
    expect(step2!.textContent).toContain('removed');
    expect(step2!.textContent).toContain('4000 ms');
    expect(step2!.textContent).toContain('set Aux.valve = false');
    expect(step2!.textContent).not.toContain('→');
    expect(step2!.querySelector('[data-testid="compare-step-before"]')).toBeNull();

    const step4 = root().querySelector(
      '[data-testid="compare-step-diff-item"][data-step-index="4"]',
    );
    expect(step4).not.toBeNull();
    expect(step4!.textContent).toContain('added');
    expect(step4!.textContent).toContain('5500 ms');
    expect(step4!.textContent).toContain('expect Pump.pressure ge 50');
    expect(step4!.textContent).not.toContain('→');
    expect(step4!.querySelector('[data-testid="compare-step-after"]')).toBeNull();
  });

  it('displays actual before/after timestamps beside changed action text even when at_ms difference is within atol', async () => {
    const before = baseDoc({
      recorded_to_ms: 100,
      steps: [
        {
          index: 1,
          kind: 'set',
          status: 'passed',
          at_ms: 10,
          text: 'set Ecu.x = 1',
        },
      ],
      series: [],
    });
    const after = baseDoc({
      recorded_to_ms: 100,
      steps: [
        {
          index: 1,
          kind: 'set',
          status: 'passed',
          at_ms: 12,
          text: 'set Ecu.y = 2',
        },
      ],
      series: [],
    });

    const d = diffTimelines(before, after, { atol: 2 });
    fixture.componentInstance.beforeDoc.set(before);
    fixture.componentInstance.afterDoc.set(after);
    fixture.componentInstance.diff.set(d);
    fixture.componentInstance.divergenceAt.set(earliestDivergenceMs(d, { atol: 2 }));
    fixture.detectChanges();

    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(timelineEl()).not.toBeNull();
    });

    const step1 = root().querySelector(
      '[data-testid="compare-step-diff-item"][data-step-index="1"]',
    );
    expect(step1).not.toBeNull();
    expect(step1!.querySelector('[data-testid="compare-step-before"]')?.textContent).toContain(
      'Before (10 ms):',
    );
    expect(step1!.querySelector('[data-testid="compare-step-before"]')?.textContent).toContain(
      'set Ecu.x = 1',
    );
    expect(step1!.querySelector('[data-testid="compare-step-after"]')?.textContent).toContain(
      'After (12 ms):',
    );
    expect(step1!.querySelector('[data-testid="compare-step-after"]')?.textContent).toContain(
      'set Ecu.y = 2',
    );
  });
});
