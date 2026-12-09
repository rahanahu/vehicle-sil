import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { vi } from 'vitest';
import type {
  VehicleSilTimelineElement,
  VehicleSilTimelineLoadDetail,
} from '@vehicle-sil/gui-client/timeline';
import { TimelineView } from './timeline-view';

function makeLoadDetail(
  overrides: Partial<VehicleSilTimelineLoadDetail> = {},
): VehicleSilTimelineLoadDetail {
  return {
    file: 'aeb.timeline.json',
    manual: false,
    scenario: 'AEB emergency braking',
    status: 'failed',
    start: 0,
    end: 977.6,
    recordedTo: 640,
    stepCount: 10,
    eventCount: 0,
    canFrameCount: 0,
    failure: {
      step: 10,
      at: 640,
      name: 'braking pressure tracking',
      text: 'ramp Brake.hyd.target_pressure to 120',
      message: 'Brake.hyd.pressure near target_pressure',
      conditions: [
        {
          variable: 'Brake.hyd.pressure',
          compare: 'near Brake.hyd.target_pressure ± 15',
          valueText: '88',
          sampleMs: 640,
          compared: [{ variable: 'Brake.hyd.target_pressure', valueText: '118', sampleMs: 640 }],
        },
      ],
      writes: [],
    },
    variables: [
      {
        name: 'ADAS.aeb.active',
        participant: 'ADAS',
        type: 'bool',
        causality: 'input',
        unit: '',
        written: true,
        watched: true,
        recorded: false,
        failing: false,
        relatedToFailure: false,
        changedNearFailure: false,
      },
      {
        name: 'ADAS.aeb.state',
        participant: 'ADAS',
        type: 'enum',
        causality: 'output',
        unit: '',
        written: false,
        watched: true,
        recorded: false,
        failing: false,
        relatedToFailure: false,
        changedNearFailure: true,
      },
      {
        name: 'Brake.hyd.pressure',
        participant: 'Brake',
        type: 'real',
        causality: 'output',
        unit: 'bar',
        written: false,
        watched: true,
        recorded: false,
        failing: true,
        relatedToFailure: true,
        changedNearFailure: true,
      },
      {
        name: 'Brake.hyd.target_pressure',
        participant: 'Brake',
        type: 'real',
        causality: 'input',
        unit: 'bar',
        written: true,
        watched: true,
        recorded: false,
        failing: true,
        relatedToFailure: true,
        changedNearFailure: true,
      },
    ],
    ...overrides,
  };
}

@Component({
  imports: [TimelineView],
  template: `<app-timeline-view
    [timelineUrl]="url()"
    [compareUrl]="compareUrl()"
    [compareRole]="compareRole()"
    [autoExpand]="autoExpand()"
    [initialStep]="initialStep()"
    [initialCursor]="initialCursor()"
  />`,
})
class Host {
  readonly url = signal('api/timeline/1');
  readonly compareUrl = signal<string | null>(null);
  readonly compareRole = signal<'after' | 'before' | null>(null);
  readonly autoExpand = signal(true);
  readonly initialStep = signal<number | null>(10);
  readonly initialCursor = signal<number | null>(null);
}

describe('TimelineView', () => {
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
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(timelineEl()).not.toBeNull();
    });
  });

  function emitLoad(detail: VehicleSilTimelineLoadDetail): void {
    const el = timelineEl()!;
    el.dispatchEvent(new CustomEvent('load', { detail }));
    fixture.detectChanges();
  }

  it('filters by search, presets, participants, and inline hide/restore without resetting cursor or step', async () => {
    const el = timelineEl()!;
    const jumpSpy = vi.spyOn(el, 'jumpToFailure').mockReturnValue(true);
    const focusSpy = vi.spyOn(el, 'focusStep').mockReturnValue(true);

    emitLoad(makeLoadDetail());
    await fixture.whenStable();

    // Above-the-fold failure strip and initial auto-jump
    expect(root().querySelector('[data-testid="timeline-failure-strip"]')?.textContent).toContain(
      '640 ms (#10 braking pressure tracking)',
    );
    expect(jumpSpy).toHaveBeenCalledWith({ preserveZoom: false });
    expect(
      root().querySelector('[data-testid="timeline-visible-count"]')?.textContent?.trim(),
    ).toBe('4 / 4');
    expect(el.variables).toBeNull();

    // Simulate user cursor & step from element events
    el.dispatchEvent(new CustomEvent('cursorchange', { detail: { cursor: 580 }, bubbles: true }));
    el.dispatchEvent(new CustomEvent('stepselect', { detail: { step: 8 }, bubbles: true }));
    fixture.detectChanges();
    expect(root().querySelector('[data-testid="timeline-readout"]')?.textContent).toContain(
      '580.0 ms',
    );
    expect(root().querySelector('[data-testid="timeline-readout"]')?.textContent).toContain(
      '選んだ手順: 8',
    );

    // Preset: changed near failure includes ADAS.aeb.state as well as failing brake signals
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-preset-changed"]')!.click();
    fixture.detectChanges();
    expect(el.variables).toEqual([
      'ADAS.aeb.state',
      'Brake.hyd.pressure',
      'Brake.hyd.target_pressure',
    ]);
    // Preset: related to failure narrows to the two failing/related brake signals
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-preset-related"]')!.click();
    fixture.detectChanges();
    expect(el.variables).toEqual(['Brake.hyd.pressure', 'Brake.hyd.target_pressure']);
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-preset-all"]')!.click();
    fixture.detectChanges();
    expect(el.variables).toBeNull();

    // Search filter with custom clear button
    const search = root().querySelector<HTMLInputElement>(
      '[data-testid="timeline-signal-search"]',
    )!;
    search.value = 'Brake';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.variables).toEqual(['Brake.hyd.pressure', 'Brake.hyd.target_pressure']);
    root()
      .querySelector<HTMLButtonElement>('[data-testid="timeline-signal-search-clear"]')!
      .click();
    fixture.detectChanges();
    expect(el.variables).toBeNull();

    // Inline variablehide event adds to hidden-strip without wiping cursor or step
    const hideEv = new CustomEvent('variablehide', {
      detail: { variable: 'ADAS.aeb.active' },
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(hideEv);
    fixture.detectChanges();
    expect(hideEv.defaultPrevented).toBe(true);
    expect(root().querySelector('[data-testid="timeline-hidden-strip"]')?.textContent).toContain(
      'ADAS.aeb.active',
    );
    expect(el.variables).toEqual([
      'ADAS.aeb.state',
      'Brake.hyd.pressure',
      'Brake.hyd.target_pressure',
    ]);

    // Restore single hidden signal via inline chip
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-restore-var"]')!.click();
    fixture.detectChanges();
    expect(root().querySelector('[data-testid="timeline-hidden-strip"]')).toBeNull();
    expect(el.variables).toBeNull();

    // Cursor and step remained 100% preserved across all filtering and hide/restore steps
    expect(root().querySelector('[data-testid="timeline-readout"]')?.textContent).toContain(
      '580.0 ms',
    );
    expect(root().querySelector('[data-testid="timeline-readout"]')?.textContent).toContain(
      '選んだ手順: 8',
    );

    // Jump to failure button preserves zoom; pre-failure window presets and nav buttons use non-sticky methods
    const resetSpy = vi.spyOn(el, 'resetView').mockImplementation(() => undefined);
    const panSpy = vi.spyOn(el, 'pan').mockImplementation(() => undefined);
    const zoomOutSpy = vi.spyOn(el, 'zoomOut').mockImplementation(() => undefined);
    const unpinSpy = vi.spyOn(el, 'unpinCursor').mockImplementation(() => undefined);

    root().querySelector<HTMLButtonElement>('[data-testid="timeline-jump-failure"]')!.click();
    expect(jumpSpy).toHaveBeenLastCalledWith({ preserveZoom: true });

    root().querySelector<HTMLButtonElement>('[data-testid="timeline-window-150"]')!.click();
    expect(jumpSpy).toHaveBeenLastCalledWith({ leadMs: 150 });

    root().querySelector<HTMLButtonElement>('[data-testid="timeline-window-300"]')!.click();
    expect(jumpSpy).toHaveBeenLastCalledWith({ leadMs: 300 });

    // Without a post-failure tail (recordedTo === failure.at), Around failure button stays hidden
    expect(root().querySelector('[data-testid="timeline-window-around-failure"]')).toBeNull();

    root().querySelector<HTMLButtonElement>('[data-testid="timeline-window-all"]')!.click();
    expect(resetSpy).toHaveBeenCalledTimes(1);

    el.dispatchEvent(
      new CustomEvent('viewchange', { detail: { from: 490, to: 670 }, bubbles: true }),
    );
    fixture.detectChanges();
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-pan-left"]')!.click();
    expect(panSpy).toHaveBeenCalledWith(-0.25);
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-pan-right"]')!.click();
    expect(panSpy).toHaveBeenCalledWith(0.25);
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-zoom-out"]')!.click();
    expect(zoomOutSpy).toHaveBeenCalledTimes(1);
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-unpin"]')!.click();
    expect(unpinSpy).toHaveBeenCalledTimes(1);

    // showStep preserves zoom once loaded
    const comp = fixture.debugElement.children[0]!.componentInstance as TimelineView;
    comp.showStep(3);
    expect(focusSpy).toHaveBeenLastCalledWith(3, { preserveZoom: true });
  });

  it('keeps the element mounted across collapse/reopen, guards in-flight Run switches, and resets all state', async () => {
    const el = timelineEl()!;
    vi.spyOn(el, 'jumpToFailure').mockReturnValue(true);
    emitLoad(makeLoadDetail());
    await fixture.whenStable();

    // Populate search, preset, hidden signal, cursor, and step
    const search = root().querySelector<HTMLInputElement>(
      '[data-testid="timeline-signal-search"]',
    )!;
    search.value = 'ADAS';
    search.dispatchEvent(new Event('input'));
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-preset-inputs"]')!.click();
    el.dispatchEvent(
      new CustomEvent('variablehide', {
        detail: { variable: 'Brake.hyd.pressure' },
        bubbles: true,
        cancelable: true,
      }),
    );
    el.dispatchEvent(new CustomEvent('cursorchange', { detail: { cursor: 410 }, bubbles: true }));
    el.dispatchEvent(new CustomEvent('stepselect', { detail: { step: 5 }, bubbles: true }));
    fixture.detectChanges();

    // Collapse & reopen: element is kept alive via [hidden] and all filter/cursor state survives
    const toggle = root().querySelector<HTMLButtonElement>('[data-testid="timeline-toggle"]')!;
    toggle.click();
    fixture.detectChanges();
    expect(timelineEl()).toBe(el);
    expect(root().querySelector<HTMLElement>('.analyzer-body')?.hidden).toBe(true);
    toggle.click();
    fixture.detectChanges();
    expect(root().querySelector<HTMLElement>('.analyzer-body')?.hidden).toBe(false);
    expect(
      root().querySelector<HTMLInputElement>('[data-testid="timeline-signal-search"]')?.value,
    ).toBe('ADAS');
    expect(root().querySelector('[data-testid="timeline-hidden-strip"]')).not.toBeNull();

    // Run switch (timelineUrl changes): clears cursor, step, search, preset, hidden signals, and meta
    fixture.componentInstance.autoExpand.set(true);
    fixture.componentInstance.initialStep.set(10);
    fixture.componentInstance.url.set('api/timeline/2');
    await fixture.whenStable();
    fixture.detectChanges();

    // In-flight stale events from Run 1 while Run 2 has not loaded yet must be ignored
    el.dispatchEvent(
      new CustomEvent('variablehide', {
        detail: { variable: 'ADAS.aeb.active' },
        bubbles: true,
        cancelable: true,
      }),
    );
    el.dispatchEvent(new CustomEvent('cursorchange', { detail: { cursor: 123 }, bubbles: true }));
    fixture.detectChanges();
    expect(root().querySelector('[data-testid="timeline-hidden-strip"]')).toBeNull();
    expect(root().querySelector('[data-testid="timeline-readout"]')?.textContent).not.toContain(
      '123.0 ms',
    );

    // When Run 2 loads as an eventless timeline, stale initialStep (10) is synced away to null
    emitLoad(makeLoadDetail({ failure: null, status: 'passed', stepCount: 0 }));
    await fixture.whenStable();
    expect(root().querySelector('[data-testid="timeline-readout"]')?.textContent?.trim()).toBe('');
    expect(root().querySelector('[data-testid="timeline-hidden-strip"]')).toBeNull();
    expect(
      root().querySelector<HTMLInputElement>('[data-testid="timeline-signal-search"]')?.value,
    ).toBe('');
    expect(
      root().querySelector('[data-testid="timeline-preset-all"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      root().querySelector('[data-testid="timeline-visible-count"]')?.textContent?.trim(),
    ).toBe('4 / 4');
  });

  it('shows Around failure quick-zoom button when recordedTo extends past failure.at and frames leadMs + trailMs', async () => {
    const el = timelineEl()!;
    const jumpSpy = vi.spyOn(el, 'jumpToFailure').mockReturnValue(true);

    emitLoad(
      makeLoadDetail({
        recordedTo: 940,
        end: 980,
      }),
    );
    await fixture.whenStable();

    const aroundBtn = root().querySelector<HTMLButtonElement>(
      '[data-testid="timeline-window-around-failure"]',
    );
    expect(aroundBtn).not.toBeNull();
    aroundBtn!.click();
    expect(jumpSpy).toHaveBeenLastCalledWith({ leadMs: 300, trailMs: 315 });
  });

  it('renders a manual-run timeline cleanly with no failure strip and working search/hide/restore', async () => {
    emitLoad(
      makeLoadDetail({
        manual: true,
        scenario: null,
        status: 'manual',
        recordedTo: 500,
        end: 520,
        stepCount: 0,
        failure: null,
        variables: [
          {
            name: 'Engine.engine.speed',
            participant: 'Engine',
            type: 'integer',
            causality: 'output',
            unit: 'rpm',
            written: false,
            watched: false,
            recorded: true,
            failing: false,
            relatedToFailure: false,
            changedNearFailure: false,
          },
          {
            name: 'Dashboard.dashboard.engine_speed',
            participant: 'Dashboard',
            type: 'integer',
            causality: 'output',
            unit: 'rpm',
            written: false,
            watched: false,
            recorded: true,
            failing: false,
            relatedToFailure: false,
            changedNearFailure: false,
          },
        ],
      }),
    );
    await fixture.whenStable();

    expect(root().querySelector('[data-testid="timeline-failure-strip"]')).toBeNull();
    expect(root().querySelector('[data-testid="timeline-preset-related"]')).toBeNull();
    expect(root().querySelector('[data-testid="timeline-preset-changed"]')).toBeNull();
    expect(
      root().querySelector('[data-testid="timeline-visible-count"]')?.textContent?.trim(),
    ).toBe('2 / 2');

    // Search filters down to Dashboard signal
    const search = root().querySelector<HTMLInputElement>(
      '[data-testid="timeline-signal-search"]',
    )!;
    search.value = 'dashboard';
    search.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(
      root().querySelector('[data-testid="timeline-visible-count"]')?.textContent?.trim(),
    ).toBe('1 / 2');

    // Inline hide and restore chip work on manual-run timelines
    timelineEl()!.dispatchEvent(
      new CustomEvent('variablehide', { detail: { variable: 'Dashboard.dashboard.engine_speed' } }),
    );
    await fixture.whenStable();
    expect(
      root().querySelector('[data-testid="timeline-visible-count"]')?.textContent?.trim(),
    ).toBe('0 / 2');
    const restoreChip = root().querySelector<HTMLButtonElement>(
      '[data-testid="timeline-restore-var"][data-variable="Dashboard.dashboard.engine_speed"]',
    );
    expect(restoreChip).not.toBeNull();
    restoreChip!.click();
    await fixture.whenStable();
    expect(
      root().querySelector('[data-testid="timeline-visible-count"]')?.textContent?.trim(),
    ).toBe('1 / 2');
  });

  it('shows a Download JSON button when open and delegates to timeline.download()', async () => {
    const el = timelineEl()!;
    const downloadSpy = vi.spyOn(el, 'download').mockReturnValue(true);

    // Hidden before timeline loads
    expect(root().querySelector('[data-testid="timeline-download"]')).toBeNull();

    emitLoad(makeLoadDetail());
    await fixture.whenStable();

    const btn = root().querySelector<HTMLButtonElement>('[data-testid="timeline-download"]');
    expect(btn).not.toBeNull();
    expect(btn!.textContent?.trim()).toBe('JSON をダウンロード');

    btn!.click();
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    // Collapsing hides the nav controls including the download button
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-toggle"]')!.click();
    await fixture.whenStable();
    expect(root().querySelector('[data-testid="timeline-download"]')).toBeNull();
  });

  it('exposes CAN navigation buttons only when canFrameCount > 0 and routes with timeline & timestamp', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const el = timelineEl()!;
    vi.spyOn(el, 'jumpToFailure').mockReturnValue(true);

    // canFrameCount === 0 -> buttons hidden
    emitLoad(makeLoadDetail({ canFrameCount: 0 }));
    await fixture.whenStable();
    expect(root().querySelector('[data-testid="timeline-open-can"]')).toBeNull();
    expect(root().querySelector('[data-testid="timeline-open-can-failure"]')).toBeNull();

    // canFrameCount > 0 -> buttons appear
    emitLoad(makeLoadDetail({ canFrameCount: 5 }));
    await fixture.whenStable();

    const failCanBtn = root().querySelector<HTMLButtonElement>(
      '[data-testid="timeline-open-can-failure"]',
    );
    const navCanBtn = root().querySelector<HTMLButtonElement>('[data-testid="timeline-open-can"]');
    expect(failCanBtn).not.toBeNull();
    expect(navCanBtn).not.toBeNull();
    expect(navCanBtn?.textContent?.trim()).toBe('CAN 記録を開く');

    failCanBtn!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: { timeline: 'api/timeline/1', at: 640 },
    });

    navCanBtn!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: { timeline: 'api/timeline/1' },
    });

    // When cursor is pinned, nav button switches label and passes ?at=<cursor>
    el.dispatchEvent(new CustomEvent('cursorchange', { detail: { cursor: 250 }, bubbles: true }));
    fixture.detectChanges();
    expect(navCanBtn?.textContent?.trim()).toBe('この時刻の CAN を開く');
    navCanBtn!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: { timeline: 'api/timeline/1', at: 250 },
    });

    // When comparing, openCanAt forwards compare & compareRole (default 'after', or explicit 'before') and allows local:* tokens
    fixture.componentInstance.compareUrl.set('api/timeline/0');
    fixture.detectChanges();
    navCanBtn!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'api/timeline/1',
        compare: 'api/timeline/0',
        compareRole: 'after',
        at: 250,
      },
    });

    fixture.componentInstance.url.set('local:after');
    fixture.componentInstance.compareUrl.set('local:before');
    fixture.componentInstance.compareRole.set('before');
    fixture.detectChanges();
    emitLoad(makeLoadDetail({ canFrameCount: 3 }));
    await fixture.whenStable();
    expect(timelineEl()!.src).toBe('');
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-open-can"]')!.click();
    expect(navSpy).toHaveBeenLastCalledWith(['/can'], {
      queryParams: {
        timeline: 'local:after',
        compare: 'local:before',
        compareRole: 'before',
      },
    });
  });

  it('applies initialCursor via pinCursor() on load and when updated after load', async () => {
    const el = timelineEl()!;
    const pinSpy = vi.spyOn(el, 'pinCursor').mockReturnValue(true);

    // Run switch with initialCursor set
    fixture.componentInstance.autoExpand.set(false);
    fixture.componentInstance.initialCursor.set(125);
    fixture.componentInstance.url.set('api/timeline/2');
    await fixture.whenStable();
    fixture.detectChanges();

    expect(
      root().querySelector('[data-testid="timeline-toggle"]')?.getAttribute('aria-expanded'),
    ).toBe('true');

    emitLoad(makeLoadDetail({ failure: null, status: 'passed', canFrameCount: 2 }));
    await fixture.whenStable();
    expect(pinSpy).toHaveBeenCalledWith(125);

    // Updating initialCursor after load pins immediately
    fixture.componentInstance.initialCursor.set(340);
    await fixture.whenStable();
    expect(pinSpy).toHaveBeenLastCalledWith(340);
  });

  it('toggles same-tab full-viewport expanded dialog with ARIA role and Escape handling', async () => {
    emitLoad(makeLoadDetail());
    await fixture.whenStable();

    const shell = root().querySelector<HTMLDialogElement>('[data-testid="timeline-shell"]')!;
    const expandBtn = root().querySelector<HTMLButtonElement>('[data-testid="timeline-expand"]')!;
    expect(shell.tagName).toBe('DIALOG');
    expect(shell.open).toBe(false);
    expect(shell.getAttribute('role')).toBe('none');
    expect(expandBtn.textContent?.trim()).toBe('大きく表示');
    expect(expandBtn.getAttribute('aria-pressed')).toBe('false');

    expandBtn.click();
    fixture.detectChanges();
    expect(shell.open).toBe(true);
    expect(shell.classList.contains('expanded')).toBe(true);
    expect(shell.getAttribute('role')).toBe('dialog');
    expect(shell.getAttribute('aria-modal')).toBe('true');
    expect(expandBtn.textContent?.trim()).toBe('元に戻す');
    expect(expandBtn.getAttribute('aria-pressed')).toBe('true');

    // Escape inside non-empty search input clears search without closing the expanded dialog
    const search = root().querySelector<HTMLInputElement>(
      '[data-testid="timeline-signal-search"]',
    )!;
    search.value = 'Brake';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    search.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    // Even if Chromium CloseWatcher fires a native cancel event on keyup, dialog stays open
    shell.dispatchEvent(new Event('cancel', { cancelable: true }));
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    expect(search.value).toBe('');
    expect(shell.open).toBe(true);
    expect(shell.classList.contains('expanded')).toBe(true);

    // Escape from a non-search input (e.g. shadow-DOM drawer input) must not clear signal search
    search.value = 'Engine';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    const otherInput = document.createElement('input');
    shell.appendChild(otherInput);
    const preventedFromOther = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    preventedFromOther.preventDefault();
    otherInput.dispatchEvent(preventedFromOther);
    fixture.detectChanges();
    expect(search.value).toBe('Engine');
    expect(shell.open).toBe(true);
    otherInput.remove();

    // Default-prevented Escape (e.g. chart unpinning cursor) does not close expanded dialog
    const chartEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    chartEsc.preventDefault();
    document.dispatchEvent(chartEsc);
    shell.dispatchEvent(new Event('cancel', { cancelable: true }));
    fixture.detectChanges();
    expect(shell.open).toBe(true);
    expect(shell.classList.contains('expanded')).toBe(true);

    // Unhandled Escape on document closes expanded view
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    fixture.detectChanges();
    expect(shell.open).toBe(false);
    expect(shell.classList.contains('expanded')).toBe(false);
    expect(shell.getAttribute('role')).toBe('none');
    expect(expandBtn.textContent?.trim()).toBe('大きく表示');

    // Run change resets expanded state unconditionally even when autoExpand stays true
    expandBtn.click();
    fixture.detectChanges();
    expect(shell.open).toBe(true);
    fixture.componentInstance.url.set('api/timeline/next-fail');
    await fixture.whenStable();
    fixture.detectChanges();
    expect(shell.open).toBe(false);
    expect(shell.classList.contains('expanded')).toBe(false);

    // Expanding while collapsed opens the timeline in one click, and closing toggle exits expanded mode
    root().querySelector<HTMLButtonElement>('[data-testid="timeline-toggle"]')!.click();
    fixture.detectChanges();
    expect(
      root().querySelector('[data-testid="timeline-toggle"]')?.getAttribute('aria-expanded'),
    ).toBe('false');
    expandBtn.click();
    fixture.detectChanges();
    expect(shell.open).toBe(true);
    expect(shell.classList.contains('expanded')).toBe(true);
    expect(
      root().querySelector('[data-testid="timeline-toggle"]')?.getAttribute('aria-expanded'),
    ).toBe('true');

    root().querySelector<HTMLButtonElement>('[data-testid="timeline-toggle"]')!.click();
    fixture.detectChanges();
    expect(shell.open).toBe(false);
    expect(shell.classList.contains('expanded')).toBe(false);
  });

  it('navigates to /can?timeline=<url>&at=<ms> on timeline opencan event and closes expanded dialog', async () => {
    const el = timelineEl()!;
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    emitLoad(makeLoadDetail({ canFrameCount: 4 }));
    await fixture.whenStable();

    const expandBtn = root().querySelector<HTMLButtonElement>('[data-testid="timeline-expand"]')!;
    const shell = root().querySelector<HTMLDialogElement>('[data-testid="timeline-shell"]')!;
    expandBtn.click();
    fixture.detectChanges();
    expect(shell.open).toBe(true);

    el.dispatchEvent(
      new CustomEvent('opencan', {
        detail: {
          atMs: 125,
          fault: {
            index: 0,
            placement: 'can_bus_simulator',
            network: 'CAN1',
            participant: 'Brake',
            controller: null,
            direction: 'rx',
            requestedStartMs: 100,
            requestedEndMs: 200,
            effectiveStartMs: 125,
            effectiveEndMs: 200,
            endReason: 'requested_end',
            dropCounts: { txCanceled: 0, rxSuppressed: 3 },
            matchedControllers: 1,
            applied: true,
          },
        },
        bubbles: true,
      }),
    );
    fixture.detectChanges();

    expect(shell.open).toBe(false);
    expect(navSpy).toHaveBeenCalledWith(['/can'], {
      queryParams: { timeline: 'api/timeline/1', at: 125 },
    });
  });

  it('handles scenario-level failure (step === null) at 40 ms, 0 ms, and legacy unknown null without fabricating a step number or jumping on null', async () => {
    const fixture = TestBed.createComponent(TimelineView);
    fixture.componentRef.setInput('timelineUrl', 'api/timeline/post-steps');
    fixture.componentRef.setInput('autoExpand', true);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement.querySelector(
      'vehicle-sil-timeline',
    ) as VehicleSilTimelineElement;
    const jumpSpy = vi.spyOn(el, 'jumpToFailure').mockReturnValue(true);

    // 1. Post-steps failure at 40 ms (step === null)
    el.dispatchEvent(
      new CustomEvent('load', {
        detail: {
          file: 'post.timeline.json',
          manual: false,
          scenario: 'post-steps dither',
          status: 'failed',
          start: 0,
          end: 80,
          recordedTo: 40,
          stepCount: 2,
          eventCount: 0,
          canFrameCount: 0,
          failure: {
            step: null,
            at: 40,
            name: null,
            text: 'scenario-write',
            message: 'dither wrote 102 at 40 ms',
            conditions: [],
            writes: [],
          },
          variables: [],
        },
      }),
    );
    fixture.detectChanges();

    expect(jumpSpy).toHaveBeenCalledWith({ preserveZoom: false });
    const head = fixture.nativeElement.querySelector('.failure-head') as HTMLElement;
    expect(head.textContent?.trim()).toBe('40 ms');
    expect(
      fixture.nativeElement.querySelector('[data-testid="timeline-jump-failure"]'),
    ).not.toBeNull();

    // 2. 0 ms scenario-level failure still displays 0 ms and jump button
    el.dispatchEvent(
      new CustomEvent('load', {
        detail: {
          file: 'zero.timeline.json',
          manual: false,
          scenario: 'zero failure',
          status: 'failed',
          start: 0,
          end: 50,
          recordedTo: 50,
          stepCount: 1,
          eventCount: 0,
          canFrameCount: 0,
          failure: {
            step: null,
            at: 0,
            name: 'dither inject',
            text: 'scenario-write',
            message: 'failed at 0 ms',
            conditions: [],
            writes: [],
          },
          variables: [],
        },
      }),
    );
    fixture.detectChanges();
    expect(
      (fixture.nativeElement.querySelector('.failure-head') as HTMLElement).textContent?.trim(),
    ).toBe('0 ms (dither inject)');
    expect(
      fixture.nativeElement.querySelector('[data-testid="timeline-jump-failure"]'),
    ).not.toBeNull();

    // 3. Legacy unknown failure time (step === null, at === null) hides jump button
    jumpSpy.mockClear();
    el.dispatchEvent(
      new CustomEvent('load', {
        detail: {
          file: 'legacy.timeline.json',
          manual: false,
          scenario: 'legacy failure',
          status: 'failed',
          start: 0,
          end: 200,
          recordedTo: 200,
          stepCount: 1,
          eventCount: 0,
          canFrameCount: 0,
          failure: {
            step: null,
            at: null,
            name: null,
            text: '',
            message: 'legacy failure',
            conditions: [],
            writes: [],
          },
          variables: [],
        },
      }),
    );
    fixture.detectChanges();
    expect(
      (fixture.nativeElement.querySelector('.failure-head') as HTMLElement).textContent?.trim(),
    ).toBe('—');
    expect(fixture.nativeElement.querySelector('[data-testid="timeline-jump-failure"]')).toBeNull();
  });
});
