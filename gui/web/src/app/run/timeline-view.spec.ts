import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { vi } from 'vitest';
import type {
  VehicleSilTimelineElement,
  VehicleSilTimelineLoadDetail,
} from '@vehicle-sil/gui-client/timeline';
import { TimelineView } from './timeline-view';

type LoadVariable = VehicleSilTimelineLoadDetail['variables'][number];

/** 既定は「監視していない・失敗に無関係」の出力。差分だけ書く。 */
function variable(name: string, extra: Partial<LoadVariable> = {}): LoadVariable {
  const participant = name.split('.')[0]!;
  return {
    name,
    participant,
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
  };
}

const FAILING = { failing: true, relatedToFailure: true, changedNearFailure: true };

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
    eventsRecording: 'unknown',
    canFrameCount: 0,
    canLog: null,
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
      variable('ADAS.aeb.active', { type: 'bool', causality: 'input', written: true }),
      variable('ADAS.aeb.state', { type: 'enum', changedNearFailure: true }),
      variable('Brake.hyd.pressure', { unit: 'bar', ...FAILING }),
      variable('Brake.hyd.target_pressure', {
        causality: 'input',
        unit: 'bar',
        written: true,
        ...FAILING,
      }),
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
  const timelineEl = () => tid<VehicleSilTimelineElement>('timeline-element');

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

  const tid = <T extends HTMLElement = HTMLElement>(id: string) =>
    root().querySelector<T>(`[data-testid="${id}"]`);
  const click = (id: string) => tid(id)!.click();

  /** 要素が上げるイベント（`variablehide` は既定動作を止められる）。 */
  function fire(el: HTMLElement, type: string, detail: object): CustomEvent {
    const event = new CustomEvent(type, { detail, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    return event;
  }

  function typeSearch(value: string): HTMLInputElement {
    const search = tid<HTMLInputElement>('timeline-signal-search')!;
    search.value = value;
    search.dispatchEvent(new Event('input'));
    return search;
  }

  function pressEscape(target: EventTarget, defaultPrevented = false): void {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    if (defaultPrevented) event.preventDefault();
    target.dispatchEvent(event);
  }

  function emitLoad(detail: VehicleSilTimelineLoadDetail): void {
    timelineEl()!.dispatchEvent(new CustomEvent('load', { detail }));
    fixture.detectChanges();
  }

  it('filters by search, presets, participants, and inline hide/restore without resetting cursor or step', async () => {
    const el = timelineEl()!;
    const jumpSpy = vi.spyOn(el, 'jumpToFailure').mockReturnValue(true);
    const focusSpy = vi.spyOn(el, 'focusStep').mockReturnValue(true);

    emitLoad(makeLoadDetail());
    await fixture.whenStable();

    // Above-the-fold failure strip and initial auto-jump
    expect(tid('timeline-failure-strip')?.textContent).toContain(
      '640 ms (#10 braking pressure tracking)',
    );
    expect(jumpSpy).toHaveBeenCalledWith({ preserveZoom: false });
    expect(tid('timeline-visible-count')?.textContent?.trim()).toBe('4 / 4');
    expect(el.variables).toBeNull();

    // Simulate user cursor & step from element events
    fire(el, 'cursorchange', { cursor: 580 });
    fire(el, 'stepselect', { step: 8 });
    fixture.detectChanges();
    expect(tid('timeline-readout')?.textContent).toContain('580.0 ms');
    expect(tid('timeline-readout')?.textContent).toContain('選んだ手順: 8');

    // Preset: changed near failure includes ADAS.aeb.state as well as failing brake signals
    click('timeline-preset-changed');
    fixture.detectChanges();
    expect(el.variables).toEqual([
      'ADAS.aeb.state',
      'Brake.hyd.pressure',
      'Brake.hyd.target_pressure',
    ]);
    // Preset: related to failure narrows to the two failing/related brake signals
    click('timeline-preset-related');
    fixture.detectChanges();
    expect(el.variables).toEqual(['Brake.hyd.pressure', 'Brake.hyd.target_pressure']);
    click('timeline-preset-all');
    fixture.detectChanges();
    expect(el.variables).toBeNull();

    // Search filter with custom clear button
    typeSearch('Brake');
    fixture.detectChanges();
    expect(el.variables).toEqual(['Brake.hyd.pressure', 'Brake.hyd.target_pressure']);
    click('timeline-signal-search-clear');
    fixture.detectChanges();
    expect(el.variables).toBeNull();

    // Inline variablehide event adds to hidden-strip without wiping cursor or step
    const hideEv = fire(el, 'variablehide', { variable: 'ADAS.aeb.active' });
    fixture.detectChanges();
    expect(hideEv.defaultPrevented).toBe(true);
    expect(tid('timeline-hidden-strip')?.textContent).toContain('ADAS.aeb.active');
    expect(el.variables).toEqual([
      'ADAS.aeb.state',
      'Brake.hyd.pressure',
      'Brake.hyd.target_pressure',
    ]);

    // Restore single hidden signal via inline chip
    click('timeline-restore-var');
    fixture.detectChanges();
    expect(tid('timeline-hidden-strip')).toBeNull();
    expect(el.variables).toBeNull();

    // Cursor and step remained 100% preserved across all filtering and hide/restore steps
    expect(tid('timeline-readout')?.textContent).toContain('580.0 ms');
    expect(tid('timeline-readout')?.textContent).toContain('選んだ手順: 8');

    // Jump to failure button preserves zoom; pre-failure window presets and nav buttons use non-sticky methods
    const resetSpy = vi.spyOn(el, 'resetView').mockImplementation(() => undefined);
    const panSpy = vi.spyOn(el, 'pan').mockImplementation(() => undefined);
    const zoomOutSpy = vi.spyOn(el, 'zoomOut').mockImplementation(() => undefined);
    const unpinSpy = vi.spyOn(el, 'unpinCursor').mockImplementation(() => undefined);

    click('timeline-jump-failure');
    expect(jumpSpy).toHaveBeenLastCalledWith({ preserveZoom: true });

    click('timeline-window-150');
    expect(jumpSpy).toHaveBeenLastCalledWith({ leadMs: 150 });

    click('timeline-window-300');
    expect(jumpSpy).toHaveBeenLastCalledWith({ leadMs: 300 });

    // Without a post-failure tail (recordedTo === failure.at), Around failure button stays hidden
    expect(tid('timeline-window-around-failure')).toBeNull();

    click('timeline-window-all');
    expect(resetSpy).toHaveBeenCalledTimes(1);

    fire(el, 'viewchange', { from: 490, to: 670 });
    fixture.detectChanges();
    click('timeline-pan-left');
    expect(panSpy).toHaveBeenCalledWith(-0.25);
    click('timeline-pan-right');
    expect(panSpy).toHaveBeenCalledWith(0.25);
    click('timeline-zoom-out');
    expect(zoomOutSpy).toHaveBeenCalledTimes(1);
    click('timeline-unpin');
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
    typeSearch('ADAS');
    click('timeline-preset-inputs');
    fire(el, 'variablehide', { variable: 'Brake.hyd.pressure' });
    fire(el, 'cursorchange', { cursor: 410 });
    fire(el, 'stepselect', { step: 5 });
    fixture.detectChanges();

    // Collapse & reopen: element is kept alive via [hidden] and all filter/cursor state survives
    const toggle = tid<HTMLButtonElement>('timeline-toggle')!;
    toggle.click();
    fixture.detectChanges();
    expect(timelineEl()).toBe(el);
    expect(root().querySelector<HTMLElement>('.analyzer-body')?.hidden).toBe(true);
    toggle.click();
    fixture.detectChanges();
    expect(root().querySelector<HTMLElement>('.analyzer-body')?.hidden).toBe(false);
    expect(tid<HTMLInputElement>('timeline-signal-search')?.value).toBe('ADAS');
    expect(tid('timeline-hidden-strip')).not.toBeNull();

    // Run switch (timelineUrl changes): clears cursor, step, search, preset, hidden signals, and meta
    fixture.componentInstance.autoExpand.set(true);
    fixture.componentInstance.initialStep.set(10);
    fixture.componentInstance.url.set('api/timeline/2');
    await fixture.whenStable();
    fixture.detectChanges();

    // In-flight stale events from Run 1 while Run 2 has not loaded yet must be ignored
    fire(el, 'variablehide', { variable: 'ADAS.aeb.active' });
    fire(el, 'cursorchange', { cursor: 123 });
    fixture.detectChanges();
    expect(tid('timeline-hidden-strip')).toBeNull();
    expect(tid('timeline-readout')?.textContent).not.toContain('123.0 ms');

    // When Run 2 loads as an eventless timeline, stale initialStep (10) is synced away to null
    emitLoad(makeLoadDetail({ failure: null, status: 'passed', stepCount: 0 }));
    await fixture.whenStable();
    expect(tid('timeline-readout')?.textContent?.trim()).toBe('');
    expect(tid('timeline-hidden-strip')).toBeNull();
    expect(tid<HTMLInputElement>('timeline-signal-search')?.value).toBe('');
    expect(tid('timeline-preset-all')?.getAttribute('aria-pressed')).toBe('true');
    expect(tid('timeline-visible-count')?.textContent?.trim()).toBe('4 / 4');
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

    const aroundBtn = tid<HTMLButtonElement>('timeline-window-around-failure');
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

    expect(tid('timeline-failure-strip')).toBeNull();
    expect(tid('timeline-preset-related')).toBeNull();
    expect(tid('timeline-preset-changed')).toBeNull();
    expect(tid('timeline-visible-count')?.textContent?.trim()).toBe('2 / 2');

    // Search filters down to Dashboard signal
    typeSearch('dashboard');
    await fixture.whenStable();
    expect(tid('timeline-visible-count')?.textContent?.trim()).toBe('1 / 2');

    // Inline hide and restore chip work on manual-run timelines
    fire(timelineEl()!, 'variablehide', { variable: 'Dashboard.dashboard.engine_speed' });
    await fixture.whenStable();
    expect(tid('timeline-visible-count')?.textContent?.trim()).toBe('0 / 2');
    const restoreChip = root().querySelector<HTMLButtonElement>(
      '[data-testid="timeline-restore-var"][data-variable="Dashboard.dashboard.engine_speed"]',
    );
    expect(restoreChip).not.toBeNull();
    restoreChip!.click();
    await fixture.whenStable();
    expect(tid('timeline-visible-count')?.textContent?.trim()).toBe('1 / 2');
  });

  it('shows a Download JSON button when open and delegates to timeline.download()', async () => {
    const el = timelineEl()!;
    const downloadSpy = vi.spyOn(el, 'download').mockReturnValue(true);

    // Hidden before timeline loads
    expect(tid('timeline-download')).toBeNull();

    emitLoad(makeLoadDetail());
    await fixture.whenStable();

    const btn = tid<HTMLButtonElement>('timeline-download');
    expect(btn).not.toBeNull();
    expect(btn!.textContent?.trim()).toBe('JSON をダウンロード');

    btn!.click();
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    // Collapsing hides the nav controls including the download button
    click('timeline-toggle');
    await fixture.whenStable();
    expect(tid('timeline-download')).toBeNull();
  });

  it('exposes CAN navigation buttons only when canFrameCount > 0 and routes with timeline & timestamp', async () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const el = timelineEl()!;
    vi.spyOn(el, 'jumpToFailure').mockReturnValue(true);

    // canFrameCount === 0 -> buttons hidden
    emitLoad(makeLoadDetail({ canFrameCount: 0 }));
    await fixture.whenStable();
    expect(tid('timeline-open-can')).toBeNull();
    expect(tid('timeline-open-can-failure')).toBeNull();

    // canFrameCount > 0 -> buttons appear
    emitLoad(makeLoadDetail({ canFrameCount: 5 }));
    await fixture.whenStable();

    const failCanBtn = tid<HTMLButtonElement>('timeline-open-can-failure');
    const navCanBtn = tid<HTMLButtonElement>('timeline-open-can');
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
    fire(el, 'cursorchange', { cursor: 250 });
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
    click('timeline-open-can');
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

    expect(tid('timeline-toggle')?.getAttribute('aria-expanded')).toBe('true');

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

    const shell = tid<HTMLDialogElement>('timeline-shell')!;
    const expandBtn = tid<HTMLButtonElement>('timeline-expand')!;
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
    const search = typeSearch('Brake');
    fixture.detectChanges();
    pressEscape(search);
    // Even if Chromium CloseWatcher fires a native cancel event on keyup, dialog stays open
    shell.dispatchEvent(new Event('cancel', { cancelable: true }));
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    expect(search.value).toBe('');
    expect(shell.open).toBe(true);

    // Escape from a non-search input (e.g. shadow-DOM drawer input) must not clear signal search
    typeSearch('Engine');
    const otherInput = shell.appendChild(document.createElement('input'));
    pressEscape(otherInput, true);
    fixture.detectChanges();
    expect(search.value).toBe('Engine');
    expect(shell.open).toBe(true);
    otherInput.remove();

    // Default-prevented Escape (e.g. chart unpinning cursor) does not close expanded dialog
    pressEscape(document, true);
    shell.dispatchEvent(new Event('cancel', { cancelable: true }));
    fixture.detectChanges();
    expect(shell.open).toBe(true);
    expect(shell.classList.contains('expanded')).toBe(true);

    // Unhandled Escape on document closes expanded view
    pressEscape(document);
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
    click('timeline-toggle');
    fixture.detectChanges();
    expect(tid('timeline-toggle')?.getAttribute('aria-expanded')).toBe('false');
    expandBtn.click();
    fixture.detectChanges();
    expect(shell.open).toBe(true);
    expect(shell.classList.contains('expanded')).toBe(true);
    expect(tid('timeline-toggle')?.getAttribute('aria-expanded')).toBe('true');

    click('timeline-toggle');
    fixture.detectChanges();
    expect(shell.open).toBe(false);
    expect(shell.classList.contains('expanded')).toBe(false);
  });

  it('navigates to /can?timeline=<url>&at=<ms> on timeline opencan event and closes expanded dialog', async () => {
    const el = timelineEl()!;
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    emitLoad(makeLoadDetail({ canFrameCount: 4 }));
    await fixture.whenStable();

    const expandBtn = tid<HTMLButtonElement>('timeline-expand')!;
    const shell = tid<HTMLDialogElement>('timeline-shell')!;
    expandBtn.click();
    fixture.detectChanges();
    expect(shell.open).toBe(true);

    fire(el, 'opencan', { atMs: 125 });
    fixture.detectChanges();

    expect(shell.open).toBe(false);
    expect(navSpy).toHaveBeenCalledWith(['/can'], {
      queryParams: { timeline: 'api/timeline/1', at: 125 },
    });
  });

  it('shows a scenario-level failure (step === null) at 40 ms, at 0 ms and with an unknown time, without fabricating a step number and without jumping on null', async () => {
    const el = timelineEl()!;
    const jumpSpy = vi.spyOn(el, 'jumpToFailure').mockReturnValue(true);
    const head = () => root().querySelector('.failure-head')?.textContent?.trim();
    const scenarioFailure = (at: number | null, name: string | null) =>
      makeLoadDetail({
        failure: { step: null, at, name, text: '', message: 'm', conditions: [], writes: [] },
      });

    emitLoad(scenarioFailure(40, null));
    expect(jumpSpy).toHaveBeenCalledWith({ preserveZoom: false });
    expect(head()).toBe('40 ms');
    expect(tid('timeline-jump-failure')).not.toBeNull();

    emitLoad(scenarioFailure(0, 'dither inject'));
    expect(head()).toBe('0 ms (dither inject)');
    expect(tid('timeline-jump-failure')).not.toBeNull();

    // Legacy unknown failure time (step === null, at === null) hides the jump button
    emitLoad(scenarioFailure(null, null));
    expect(head()).toBe('—');
    expect(tid('timeline-jump-failure')).toBeNull();
  });
});
