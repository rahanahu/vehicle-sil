import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { RetainedTimelineSummary } from '@vehicle-sil/gui-client';
import { TimelineSourceToken } from '../core/timeline-compare-store';
import { TimelineCompareBar } from './timeline-compare-bar';

const RETAINED: RetainedTimelineSummary[] = [
  {
    run_id: '1',
    timeline_url: 'api/timeline/1',
    file: 'sim.yaml',
    variant: null,
    scenario: 'scenarios/a.yaml',
    scenario_name: 'baseline',
    case: null,
    params: null,
    status: 'passed',
    started_at: '2026-12-09T00:00:00Z',
    ended_at: '2026-12-09T00:00:01Z',
    ended_sim_ms: 100,
    has_can_log: true,
  },
  {
    run_id: '2',
    timeline_url: 'api/timeline/2',
    file: 'sim.yaml',
    variant: 'fast',
    scenario: 'scenarios/a.yaml',
    scenario_name: 'candidate',
    case: 'high',
    params: null,
    status: 'failed',
    started_at: '2026-12-09T00:01:00Z',
    ended_at: '2026-12-09T00:01:01Z',
    ended_sim_ms: 120,
    has_can_log: false,
  },
];

@Component({
  imports: [TimelineCompareBar],
  template: `<app-timeline-compare-bar
    [afterToken]="afterToken()"
    [beforeToken]="beforeToken()"
    [afterLabel]="afterLabel()"
    [beforeLabel]="beforeLabel()"
    [retainedTimelines]="retained()"
    [localAfterName]="localAfterName()"
    [localBeforeName]="localBeforeName()"
    [standaloneHref]="standaloneHref()"
    [localFileError]="localFileError()"
    (selectAfter)="selectedAfter.push($event)"
    (selectBefore)="selectedBefore.push($event)"
    (selectAfterFile)="selectedAfterFiles.push($event.name)"
    (selectBeforeFile)="selectedBeforeFiles.push($event.name)"
    (swapSides)="swaps = swaps + 1"
    (returnToLive)="returns = returns + 1"
    (dismissLocalFileError)="dismisses = dismisses + 1"
  />`,
})
class Host {
  readonly afterToken = signal<TimelineSourceToken | null>('api/timeline/2');
  readonly beforeToken = signal<TimelineSourceToken | null>('api/timeline/1');
  readonly afterLabel = signal('candidate (#2)');
  readonly beforeLabel = signal('baseline (#1)');
  readonly retained = signal<readonly RetainedTimelineSummary[]>(RETAINED);
  readonly localAfterName = signal<string | null>(null);
  readonly localBeforeName = signal<string | null>(null);
  readonly standaloneHref = signal<string | null>(
    'timeline/?src=%2Fapi%2Ftimeline%2F2&compare=%2Fapi%2Ftimeline%2F1&lang=ja',
  );
  readonly localFileError = signal<string | null>(null);
  readonly selectedAfter: string[] = [];
  readonly selectedBefore: (string | null)[] = [];
  readonly selectedAfterFiles: string[] = [];
  readonly selectedBeforeFiles: string[] = [];
  swaps = 0;
  returns = 0;
  dismisses = 0;
}

describe('TimelineCompareBar', () => {
  let fixture: ComponentFixture<Host>;
  const root = () => fixture.nativeElement as HTMLElement;

  beforeEach(async () => {
    fixture = TestBed.createComponent(Host);
    await fixture.whenStable();
  });

  it('lists retained runs newest-first, supports swapping, clearing Before, standalone link, and return to live', async () => {
    const afterSelect = root().querySelector<HTMLSelectElement>(
      '[data-testid="compare-after-select"]',
    )!;
    const beforeSelect = root().querySelector<HTMLSelectElement>(
      '[data-testid="compare-before-select"]',
    )!;
    expect(afterSelect.options[0]?.value).toBe('api/timeline/2');
    expect(afterSelect.options[1]?.value).toBe('api/timeline/1');

    // Swap button enabled when both sides are present
    const swapBtn = root().querySelector<HTMLButtonElement>('[data-testid="compare-swap-btn"]')!;
    expect(swapBtn.disabled).toBe(false);
    swapBtn.click();
    expect(fixture.componentInstance.swaps).toBe(1);

    // Clearing Before emits null and disables swap button once reflected
    beforeSelect.value = '';
    beforeSelect.dispatchEvent(new Event('change'));
    expect(fixture.componentInstance.selectedBefore).toEqual([null]);

    fixture.componentInstance.beforeToken.set(null);
    await fixture.whenStable();
    expect(swapBtn.disabled).toBe(true);

    // Selecting After emits new server path
    afterSelect.value = 'api/timeline/1';
    afterSelect.dispatchEvent(new Event('change'));
    expect(fixture.componentInstance.selectedAfter).toEqual(['api/timeline/1']);

    // Standalone link & Return to live button
    const link = root().querySelector<HTMLAnchorElement>(
      '[data-testid="compare-standalone-link"]',
    )!;
    expect(link.getAttribute('href')).toContain('compare=%2Fapi%2Ftimeline%2F1');
    expect(link.rel).toBe('opener');

    root().querySelector<HTMLButtonElement>('[data-testid="compare-return-live"]')!.click();
    expect(fixture.componentInstance.returns).toBe(1);
  });

  it('shows a cached fallback option for evicted server runs and surfaces dismissible local file errors', async () => {
    fixture.componentInstance.retained.set([]);
    fixture.componentInstance.afterToken.set('api/timeline/99');
    fixture.componentInstance.afterLabel.set('evicted (#99)');
    fixture.componentInstance.standaloneHref.set(null);
    fixture.componentInstance.localFileError.set('not a timeline');
    await fixture.whenStable();

    const afterSelect = root().querySelector<HTMLSelectElement>(
      '[data-testid="compare-after-select"]',
    )!;
    expect(afterSelect.options[0]?.value).toBe('api/timeline/99');
    expect(afterSelect.options[0]?.textContent).toContain('evicted (#99)');
    expect(root().querySelector('[data-testid="compare-standalone-link"]')).toBeNull();

    expect(root().querySelector('[data-testid="compare-local-file-error"]')?.textContent).toContain(
      'not a timeline',
    );
    root().querySelector<HTMLButtonElement>('[data-testid="compare-dismiss-file-error"]')!.click();
    expect(fixture.componentInstance.dismisses).toBe(1);
  });

  it('keeps After and Before <select> values synced before and after async retainedTimelines arrival', async () => {
    // Re-create starting with empty retainedTimelines (pre-WS hello) and older run ids 1 & 2
    TestBed.resetTestingModule();
    const fresh = TestBed.createComponent(Host);
    fresh.componentInstance.retained.set([]);
    fresh.componentInstance.afterToken.set('api/timeline/1');
    fresh.componentInstance.beforeToken.set('api/timeline/2');
    fresh.componentInstance.afterLabel.set('baseline (#1)');
    fresh.componentInstance.beforeLabel.set('candidate (#2)');
    fresh.detectChanges();
    await fresh.whenStable();

    const el = fresh.nativeElement as HTMLElement;
    const afterSelect = el.querySelector<HTMLSelectElement>(
      '[data-testid="compare-after-select"]',
    )!;
    const beforeSelect = el.querySelector<HTMLSelectElement>(
      '[data-testid="compare-before-select"]',
    )!;
    expect(afterSelect.value).toBe('api/timeline/1');
    expect(beforeSelect.value).toBe('api/timeline/2');

    // Async WS hello arrives with [1, 2, 3] (newest run 3 at index 0) -> selections must stay 1 & 2
    fresh.componentInstance.retained.set([
      ...RETAINED,
      {
        ...RETAINED[1]!,
        run_id: '3',
        timeline_url: 'api/timeline/3',
        scenario_name: 'newest',
      },
    ]);
    fresh.detectChanges();
    await fresh.whenStable();

    expect(afterSelect.value).toBe('api/timeline/1');
    expect(beforeSelect.value).toBe('api/timeline/2');
  });
});
