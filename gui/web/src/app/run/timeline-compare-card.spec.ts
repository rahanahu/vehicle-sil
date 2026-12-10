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
    canFrameCount: 2,
    failure: null,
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
        failing: false,
        relatedToFailure: false,
        changedNearFailure: false,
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
        failing: true,
        relatedToFailure: true,
        changedNearFailure: true,
      },
    ],
  };
}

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
    const before = baseDoc({
      scenario: {
        name: 'brake-check',
        file: 'scenarios/brake.yaml',
        status: 'failed',
        over_at_ms: 200,
        failed_at_ms: 150,
        code: 'step-timeout',
      },
      steps: [
        {
          index: 1,
          kind: 'expect',
          status: 'failed',
          at_ms: 100,
          code: 'condition-unmet',
          text: 'expect Brake.hyd.pressure ge 80',
          failure: {
            at_ms: 100,
            code: 'condition-unmet',
            write: 0,
            conditions: [
              {
                condition: 0,
                variable: 'Brake.hyd.pressure',
                expected: [{ op: 'ge', value: 80 }],
                actual: 60,
                sample_ms: 100,
              },
            ],
            writes: [
              {
                variable: 'ADAS.aeb.active',
                at_ms: 50,
                value: true,
                applied: true,
              },
            ],
          },
          can_evidence: {
            network: 'CAN1',
            kind: 'j1939',
            pgn: 0xf004,
            sa: 0x0b,
            at_ms: 100,
            observable_at_ms: 95,
            matched_count: 1,
            signals: [
              {
                name: 'BrakePressure',
                expected: '>= 80',
                actual: '60',
                state: 'ok',
                matched: false,
              },
            ],
          },
        },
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
      scenario: {
        name: 'brake-check',
        file: 'scenarios/brake.yaml',
        status: 'failed',
        over_at_ms: 200,
        failed_at_ms: 160,
        code: 'write-rejected',
      },
      steps: [
        {
          index: 1,
          kind: 'expect',
          status: 'failed',
          at_ms: 120,
          code: 'condition-unmet',
          text: 'expect Brake.hyd.pressure ge 80',
          failure: {
            at_ms: 120,
            code: 'condition-unmet',
            write: 1,
            conditions: [
              {
                condition: 0,
                variable: 'Brake.hyd.pressure',
                expected: [{ op: 'ge', value: 80 }],
                actual: 45,
                sample_ms: 120,
              },
            ],
            writes: [
              {
                variable: 'ADAS.aeb.active',
                at_ms: 55,
                value: true,
                applied: false,
                reason: 'late',
              },
              {
                variable: 'Brake.hyd.pressure',
                at_ms: 60,
                value: 45,
                applied: true,
              },
            ],
          },
          can_evidence: {
            network: 'CAN1',
            kind: 'j1939',
            pgn: 0xf004,
            sa: 0x0b,
            at_ms: 120,
            observable_at_ms: 115,
            matched_count: 0,
            signals: [
              {
                name: 'BrakePressure',
                expected: '>= 80',
                actual: '45',
                state: 'ok',
                matched: false,
              },
            ],
          },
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
            [100, 45],
            [200, 45],
          ],
        },
      ],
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
    const before = baseDoc({
      recorded_to_ms: 100,
      series: [
        {
          variable: 'Brake.hyd.pressure',
          source: 'sampled',
          points: [
            [0, 0],
            [100, 90],
          ],
        },
      ],
    });
    const after = baseDoc({
      recorded_to_ms: 200,
      series: [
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
    });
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
    const before = baseDoc({
      scenario: {
        name: 'step0-check',
        file: 'scenarios/step0.yaml',
        status: 'failed',
        over_at_ms: 100,
        failed_at_ms: 0,
        code: 'before-step0',
      },
      steps: [
        {
          index: 1,
          kind: 'expect',
          status: 'failed',
          at_ms: 0,
          code: 'condition-unmet',
          text: 'expect Brake.hyd.pressure ge 80',
          failure: {
            at_ms: 0,
            code: 'condition-unmet',
            conditions: [
              {
                condition: 0,
                variable: 'Brake.hyd.pressure',
                expected: [{ op: 'ge', value: 80 }],
                actual: 10,
                sample_ms: 0,
              },
            ],
            writes: [
              {
                variable: 'ADAS.aeb.active',
                at_ms: 0,
                value: false,
                applied: true,
              },
            ],
          },
          can_evidence: {
            network: 'CAN1',
            kind: 'raw',
            can_id: 0x123,
            at_ms: 0,
            observable_at_ms: 0,
            matched_count: 1,
            signals: [],
          },
        },
      ],
      series: [
        {
          variable: 'Brake.hyd.pressure',
          source: 'sampled',
          points: [
            [0, 10],
            [100, 10],
          ],
        },
      ],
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
      scenario: {
        name: 'step0-check',
        file: 'scenarios/step0.yaml',
        status: 'failed',
        over_at_ms: 100,
        failed_at_ms: 0,
        code: 'after-step0',
      },
      steps: [
        {
          index: 1,
          kind: 'expect',
          status: 'failed',
          at_ms: 0,
          code: 'condition-unmet',
          text: 'expect Brake.hyd.pressure ge 80',
          failure: {
            at_ms: 0,
            code: 'condition-unmet',
            conditions: [
              {
                condition: 0,
                variable: 'Brake.hyd.pressure',
                expected: [{ op: 'ge', value: 80 }],
                actual: 20,
                sample_ms: 0,
              },
            ],
            writes: [
              {
                variable: 'ADAS.aeb.active',
                at_ms: 0,
                value: true,
                applied: false,
                reason: 'late',
              },
            ],
          },
          can_evidence: {
            network: 'CAN1',
            kind: 'raw',
            can_id: 0x123,
            at_ms: 0,
            observable_at_ms: 0,
            matched_count: 0,
            signals: [],
          },
        },
      ],
      series: [
        {
          variable: 'Brake.hyd.pressure',
          source: 'sampled',
          points: [
            [0, 20],
            [100, 20],
          ],
        },
      ],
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
});
