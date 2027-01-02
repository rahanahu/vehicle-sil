import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { MatDialog } from '@angular/material/dialog';
import { MatSidenavContent } from '@angular/material/sidenav';
import { Subject } from 'rxjs';
import { BATCH_MS, type SessionView } from '@vehicle-sil/gui-client/low';
import { FakeWebSockets, httpExamples, webSocketExamples } from '@vehicle-sil/gui-client/testing';
import { App } from './app';
import { ControlBar } from './control-bar';
import { Layout, WidthClass } from './core/layout/layout';
import { SOCKET_FACTORY } from './core/session/gui-client';
import { RunCommands } from './core/session/run-commands';
import { RunInputLifetime, RunInputPin } from './core/session/run-input-lifetime';
import { THEME_STORAGE_KEY } from './core/theme/theme-choice';
import { ACTION_GUARD } from './run/run-outcome';
import {
  ControlBarMocks,
  ControlBarMockInit,
  OK_CONTROL,
  controlBarProviders,
  createControlBarMocks,
  makeDraftSnapshot,
  onlineStatus,
} from './testing/control-bar-test-harness';

/** ControlBar を、偽の SimulationTime / RunCommands / ServerConnection で単体に作る。 */
async function mountControlBar(init: ControlBarMockInit = {}, actionGuard = 0) {
  const m = createControlBarMocks(init);
  await TestBed.configureTestingModule({
    imports: [ControlBar],
    providers: controlBarProviders(m, actionGuard),
  }).compileComponents();
  const fixture = TestBed.createComponent(ControlBar);
  await fixture.whenStable();
  return { m, fixture, el: fixture.nativeElement as HTMLElement };
}

describe('App', () => {
  const widthClass = signal<WidthClass>('wide');
  let m: ControlBarMocks;

  beforeEach(async () => {
    localStorage.removeItem(THEME_STORAGE_KEY);
    document.querySelector('meta[name="color-scheme"]')?.remove();
    widthClass.set('wide');
    m = createControlBarMocks();

    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        { provide: Layout, useValue: { widthClass } },
        ...controlBarProviders(m),
      ],
    }).compileComponents();
  });

  afterEach(() => {
    localStorage.removeItem(THEME_STORAGE_KEY);
    document.querySelector('meta[name="color-scheme"]')?.remove();
  });

  function query(element: HTMLElement, testId: string): HTMLElement | null {
    return element.querySelector(`[data-testid="${testId}"]`);
  }

  it('shows the title, 2-tier header, and a router outlet', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    expect(query(element, 'app-title')?.textContent).toContain('vehicle-sil');
    expect(query(element, 'control-bar')).not.toBeNull();
    expect(element.querySelector('router-outlet')).not.toBeNull();
  });

  it('switches between horizontal top tabs and the compact drawer with the width class', async () => {
    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    const navMode = () => query(element, 'nav')?.getAttribute('data-nav-mode');

    await fixture.whenStable();
    expect(navMode()).toBe('tabs');
    expect(query(element, 'nav-toggle')).toBeNull();

    widthClass.set('medium');
    await fixture.whenStable();
    expect(navMode()).toBe('tabs');
    expect(element.getAttribute('data-width')).toBe('medium');
    expect(query(element, 'nav-toggle')).toBeNull();

    widthClass.set('compact');
    await fixture.whenStable();
    expect(navMode()).toBe('drawer');
    const toggle = query(element, 'nav-toggle');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-label')).toBe('ナビゲーションを開く');

    toggle?.click();
    await fixture.whenStable();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(toggle?.getAttribute('aria-label')).toBe('ナビゲーションを閉じる');
  });

  it('puts the focus back on the toggle when Esc closes the drawer, even while it opens', async () => {
    widthClass.set('compact');
    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    document.body.appendChild(element);
    await fixture.whenStable();
    const toggle = query(element, 'nav-toggle') as HTMLElement;
    toggle.focus();
    toggle.click();
    await fixture.whenStable();
    const link = query(element, 'nav')?.querySelector('a') as HTMLElement;
    link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle);
    element.remove();
  });

  it('toggles Light/Dark theme and updates the button label and color-scheme meta', async () => {
    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const button = query(element, 'theme-toggle') as HTMLButtonElement;
    const initialLabel = button.getAttribute('aria-label');
    button.click();
    await fixture.whenStable();

    expect(button.getAttribute('aria-label')).not.toBe(initialLabel);
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    expect(meta?.content === 'dark' || meta?.content === 'light').toBe(true);
  });

  it('displays live telemetry in Tier 2 and sends target speed changes via SimulationTime', async () => {
    const runTarget = { run_id: 'r1', instance: 'i1' };
    m.target.set(runTarget);
    m.status.set(onlineStatus({ run: 'running', run_id: 'r1', file: 'sim.yaml' }));
    m.paused.set(false);
    m.simMs.set(12345);
    m.speed.set(1);
    m.actualSpeed.set(0.98);
    m.lateness.set({ lateSteps: 2, maxLateMs: 14, slippedMs: 22, lateMs: 7 });
    m.behind.set(true);
    m.setControl('speed', {
      ok: true,
      reason: null,
      caution: null,
      min: 0.5,
      max: 10,
      fastest: true,
    });

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    expect(query(element, 'sim-time')?.textContent).toContain('12.345 s');
    expect(query(element, 'header-actual-speed')?.textContent).toContain('0.98x');
    expect(query(element, 'header-lag')?.textContent).toContain('7 ms');
    expect(query(element, 'header-lag')?.getAttribute('data-behind')).toBe('true');
    expect(query(element, 'outcome')?.textContent).toContain('実行中');
    expect(query(element, 'header-speed-1')?.getAttribute('aria-pressed')).toBe('true');

    const speed2Btn = query(element, 'header-speed-2') as HTMLButtonElement;
    expect(speed2Btn.disabled).toBe(false);
    speed2Btn.click();
    expect(m.calls.setSpeed).toEqual([{ value: 2, target: runTarget }]);

    const maxBtn = query(element, 'header-speed-max') as HTMLButtonElement;
    maxBtn.click();
    expect(m.calls.setSpeed[1]).toEqual({ value: 'max', target: runTarget });

    const custom = query(element, 'header-custom-speed') as HTMLInputElement;
    custom.value = '3.5';
    custom.dispatchEvent(new Event('input'));
    (query(element, 'header-custom-speed-apply') as HTMLButtonElement).click();
    expect(m.calls.setSpeed[2]).toEqual({ value: 3.5, target: runTarget });
    custom.value = '20';
    custom.dispatchEvent(new Event('input'));
    (query(element, 'header-custom-speed-apply') as HTMLButtonElement).click();
    expect(m.calls.setSpeed).toHaveLength(3);
  });

  it('drops a custom speed edited for an old run, including repeated keys', async () => {
    m.target.set({ instance: 'i1', run_id: 'a' });
    m.status.set(onlineStatus({ run: 'running', run_id: 'a', file: 'sim.yaml' }));
    m.setControl('speed', {
      ok: true,
      reason: null,
      caution: null,
      min: 0.5,
      max: 10,
      fastest: true,
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const custom = query(element, 'header-custom-speed') as HTMLInputElement;
    const apply = query(element, 'header-custom-speed-apply') as HTMLButtonElement;
    custom.dispatchEvent(new KeyboardEvent('keydown', { key: '2' }));
    custom.value = '2.75';
    custom.dispatchEvent(new Event('input'));
    TestBed.tick();
    m.target.set({ instance: 'i1', run_id: 'b' });
    m.status.set(onlineStatus({ run: 'running', run_id: 'b', file: 'sim.yaml' }));
    TestBed.tick();
    expect(custom.value).toBe('');
    custom.dispatchEvent(new KeyboardEvent('keydown', { key: '6' }));
    custom.value = '6';
    custom.dispatchEvent(new Event('input'));
    expect(custom.value).toBe('');
    custom.dispatchEvent(new KeyboardEvent('keydown', { key: '2', repeat: true }));
    custom.value = '2';
    custom.dispatchEvent(new Event('input'));
    apply.click();
    expect(m.calls.setSpeed).toEqual([]);
    custom.dispatchEvent(new Event('focus'));
    custom.value = '3';
    custom.dispatchEvent(new Event('input'));
    apply.click();
    expect(m.calls.setSpeed).toEqual([{ value: 3, target: { instance: 'i1', run_id: 'b' } }]);
    expect(custom.value).toBe('');
  });

  it('drops a custom speed after reconnecting to the same run', async () => {
    const epoch = signal(1);
    const origins = new WeakMap<RunInputPin, number>();
    m.target.set({ instance: 'i1', run_id: 'a' });
    m.status.set(onlineStatus({ run: 'running', run_id: 'a', file: 'sim.yaml' }));
    m.setControl('speed', {
      ok: true,
      reason: null,
      caution: null,
      min: 0.5,
      max: 10,
      fastest: true,
    });
    const current = (pin: RunInputPin | null): pin is RunInputPin =>
      !!pin && origins.get(pin) === epoch();
    TestBed.overrideProvider(RunInputLifetime, {
      useValue: {
        capture: () => {
          const pin = { target: m.target(), ready: true };
          origins.set(pin, epoch());
          return pin;
        },
        isCurrent: current,
        isSameRun: current,
      },
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const custom = query(element, 'header-custom-speed') as HTMLInputElement;
    custom.value = '2.75';
    custom.dispatchEvent(new Event('input'));
    TestBed.tick();
    epoch.set(2);
    TestBed.tick();
    expect(custom.value).toBe('');
    (query(element, 'header-custom-speed-apply') as HTMLButtonElement).click();
    expect(m.calls.setSpeed).toEqual([]);
  });

  it('describes speed limits and the reason or caution in the header', async () => {
    m.target.set({ instance: 'i1', run_id: 'a' });
    m.status.set(onlineStatus({ run: 'running', run_id: 'a', file: 'sim.yaml' }));
    m.setControl('speed', {
      ok: false,
      reason: { code: 'busy', message: 'wait' },
      caution: null,
      min: 1,
      max: 1,
      fastest: false,
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const group = query(element, 'header-speed-group')!;
    const reason = query(element, 'header-speed-reason')!;
    expect(group.getAttribute('aria-describedby')).toContain('header-speed-reason');
    expect(query(element, 'header-speed-limits')?.textContent).toContain('1 から 1');
    expect(reason.textContent).toContain('答えを待っています');
    expect(reason.classList.contains('sr-only')).toBe(true);

    const active = query(element, 'header-speed-1') as HTMLButtonElement;
    const outOfRange = query(element, 'header-speed-2') as HTMLButtonElement;
    const maxBtn = query(element, 'header-speed-max') as HTMLButtonElement;
    expect(active.disabled).toBe(true);
    expect(getComputedStyle(active).opacity).toBe('1');
    expect(getComputedStyle(active).cursor).toBe('progress');
    expect(outOfRange.disabled).toBe(true);
    expect(getComputedStyle(outOfRange).opacity).toBe('0.45');
    expect(getComputedStyle(outOfRange).cursor).toBe('not-allowed');
    expect(maxBtn.disabled).toBe(true);
    expect(getComputedStyle(maxBtn).opacity).toBe('0.45');
    expect(getComputedStyle(maxBtn).cursor).toBe('not-allowed');
    active.click();
    expect(m.calls.setSpeed).toEqual([]);

    // Non-busy disabled reasons (unsupported / offline / ended) stay dimmed (0.45) and show reason visibly
    m.setControl('speed', {
      ok: false,
      reason: { code: 'unsupported', message: 'fixed speed' },
      caution: null,
      min: 1,
      max: 1,
      fastest: false,
    });
    await fixture.whenStable();
    expect(reason.classList.contains('sr-only')).toBe(false);
    expect(active.disabled).toBe(true);
    expect(getComputedStyle(active).opacity).toBe('0.45');
    expect(getComputedStyle(active).cursor).toBe('not-allowed');

    // Offline even with busy reason must stay dimmed (0.45) and not hide reason
    m.status.set(onlineStatus({ link: 'offline', run: 'running', run_id: 'a', file: 'sim.yaml' }));
    m.setControl('speed', {
      ok: false,
      reason: { code: 'busy', message: 'wait' },
      caution: null,
      min: 0.5,
      max: 10,
      fastest: true,
    });
    await fixture.whenStable();
    expect(reason.classList.contains('sr-only')).toBe(false);
    expect(active.disabled).toBe(true);
    expect(getComputedStyle(active).opacity).toBe('0.45');
    expect(getComputedStyle(active).cursor).toBe('not-allowed');

    // Ended + offline stays dimmed (0.45) and does not hide reason
    m.status.set(onlineStatus({ link: 'offline', run: 'ended', run_id: 'a', file: 'sim.yaml' }));
    await fixture.whenStable();
    expect(reason.classList.contains('sr-only')).toBe(false);
    expect(active.disabled).toBe(true);
    expect(getComputedStyle(active).opacity).toBe('0.45');
    expect(getComputedStyle(active).cursor).toBe('not-allowed');

    // Ended + online (draft mode) does not enter speedWaiting even if speed control still reports busy
    m.status.set(onlineStatus({ link: 'online', run: 'ended', run_id: 'a', file: 'sim.yaml' }));
    await fixture.whenStable();
    expect(reason.classList.contains('sr-only')).toBe(false);
    expect(active.disabled).toBe(false);
    expect(getComputedStyle(active).cursor).not.toBe('progress');

    // Running + online + busy with fastest allowed keeps Max brightened too
    m.status.set(onlineStatus({ run: 'running', run_id: 'a', file: 'sim.yaml' }));
    await fixture.whenStable();
    expect(reason.classList.contains('sr-only')).toBe(true);
    expect(maxBtn.disabled).toBe(true);
    expect(getComputedStyle(maxBtn).opacity).toBe('1');
    expect(getComputedStyle(maxBtn).cursor).toBe('progress');

    // Busy cleared -> normal reason/caution restored visibly
    m.setControl('speed', {
      ok: true,
      reason: null,
      caution: { code: 'outside-not-real-time', message: 'external clock may lag' } as never,
      min: 0.5,
      max: 10,
      fastest: true,
    });
    await fixture.whenStable();
    expect(reason.classList.contains('sr-only')).toBe(false);
    expect(reason.textContent).toContain('external clock may lag');
    expect(query(element, 'header-speed-limits')?.textContent).toContain('0.5 から 10');
  });

  it('gates outcome pill on FrontStatus.link even after WebSocket opens', async () => {
    m.connectionState.set('open');
    m.status.set(onlineStatus({ link: 'connecting' }));

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const pill = () => query(element, 'outcome');
    expect(pill()?.textContent).toContain('接続中');
    expect(pill()?.getAttribute('data-tone')).toBe('muted');

    for (const link of ['offline', 'rejected', 'incompatible'] as const) {
      m.status.set({
        link,
        run: 'running',
        run_id: 'r1',
        target: null,
        file: 'sim.yaml',
        result: null,
        problem: null,
      });
      await fixture.whenStable();
      expect(pill()?.textContent).toContain('未接続');
      expect(pill()?.getAttribute('data-tone')).toBe('warn');
    }

    m.status.set(onlineStatus());
    await fixture.whenStable();
    expect(pill()?.textContent).toContain('まだ実行していません。');
  });

  it('gates header-lag display on paced or behind so unpaced Max speed does not show 0 ms', async () => {
    m.status.set(onlineStatus({ run: 'running', run_id: 'r1', file: 'sim.yaml' }));
    m.speed.set('max');
    m.paced.set(false);
    m.behind.set(false);
    m.lateness.set({ lateSteps: 0, maxLateMs: 0, slippedMs: 0, lateMs: 0 });

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const lag = () => query(element, 'header-lag');
    expect(lag()?.textContent).toContain('—');
    expect(lag()?.textContent).not.toContain('0 ms');

    // Paced run shows lag even when 0 ms
    m.speed.set(1);
    m.paced.set(true);
    await fixture.whenStable();
    expect(lag()?.textContent).toContain('0 ms');

    // Switched back to unpaced Max after falling behind: keeps showing lag while behind is true
    m.speed.set('max');
    m.paced.set(false);
    m.behind.set(true);
    m.lateness.set({ lateSteps: 3, maxLateMs: 12, slippedMs: 25, lateMs: 9 });
    await fixture.whenStable();
    expect(lag()?.textContent).toContain('9 ms');
    expect(lag()?.getAttribute('data-behind')).toBe('true');
  });

  it('resets sidenav-content scrollTop to 0 when navigating between routes without fragment', async () => {
    const router = TestBed.inject(Router);
    router.resetConfig([
      { path: 'run', children: [] },
      { path: 'variables', children: [] },
      { path: 'design', children: [] },
    ]);

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await router.navigateByUrl('/run');

    const contentDebug = fixture.debugElement.query(By.directive(MatSidenavContent));
    const scrollEl = contentDebug.nativeElement as HTMLElement;

    // Simulate scrolling down on /run, then switching tabs to /variables
    let mockScrollTop = 240;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => mockScrollTop,
      set: (v: number) => {
        mockScrollTop = v;
      },
    });

    await router.navigateByUrl('/variables');
    expect(mockScrollTop).toBe(0);

    // Same-route queryParam update should preserve scroll position
    mockScrollTop = 180;
    await router.navigateByUrl('/variables?filter=speed');
    expect(mockScrollTop).toBe(180);

    // Navigating with a URL fragment should preserve browser/target fragment scroll
    await router.navigateByUrl('/design#network');
    expect(mockScrollTop).toBe(180);

    // Navigating to another route without fragment resets scrollTop to 0
    await router.navigateByUrl('/run');
    expect(mockScrollTop).toBe(0);
  });

  it('wires authoritative Tier 2 execution, transport, step input, and idle speed controls', async () => {
    const runTarget = { run_id: 'r2', instance: 'i2' };
    m.target.set(runTarget);
    m.status.set(onlineStatus({ file: 'sim.yaml' }));
    m.draftSnapshot.set(makeDraftSnapshot({ file: 'custom.yaml' }));
    m.setControl('start', { ok: true, reason: null, caution: null });

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const startBtn = () => query(element, 'start') as HTMLButtonElement;
    const stopBtn = () => query(element, 'stop') as HTMLButtonElement;
    const pauseBtn = () => query(element, 'pause') as HTMLButtonElement | null;
    const resumeBtn = () => query(element, 'resume') as HTMLButtonElement | null;
    const stepInput = () => query(element, 'header-step-ms') as HTMLInputElement;
    const stepBtn = () => query(element, 'header-step') as HTMLButtonElement;

    // Idle state: Start ready, Stop/Pause/Resume aria-disabled, idle speed updates draftSpeed
    expect(startBtn().getAttribute('aria-disabled')).not.toBe('true');
    expect(startBtn().textContent).toContain('開始');
    expect(stopBtn().getAttribute('aria-disabled')).toBe('true');
    expect(pauseBtn()?.getAttribute('aria-disabled')).toBe('true');
    expect(resumeBtn()?.getAttribute('aria-disabled')).toBe('true');
    expect(stepBtn().disabled).toBe(true);
    expect(stepInput().value).toBe('100');

    (query(element, 'header-speed-max') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(m.preferredSpeed()).toBe('max');
    expect(query(element, 'header-speed-max')?.getAttribute('aria-pressed')).toBe('true');

    startBtn().click();
    expect(m.calls.startDraft).toBe(1);

    // Running state: Start aria-disabled, Pause and Stop enabled, Resume aria-disabled
    m.setControl('start', {
      ok: false,
      reason: { code: 'already-running', message: 'running' },
      caution: null,
    });
    m.setControl('stop', { ok: true, reason: null, caution: null });
    m.setControl('pause', { ok: true, reason: null, caution: null });
    m.setControl('resume', {
      ok: false,
      reason: { code: 'not-paused', message: 'running' },
      caution: null,
    });
    m.setControl('step', {
      ok: false,
      reason: { code: 'not-paused', message: 'running' },
      caution: null,
      min_ms: 5,
      max_ms: 1000,
    });
    m.status.set(onlineStatus({ run: 'running', run_id: 'r1', file: 'sim.yaml' }));
    await fixture.whenStable();

    expect(startBtn().getAttribute('aria-disabled')).toBe('true');
    expect(pauseBtn()?.getAttribute('aria-disabled')).not.toBe('true');
    expect(resumeBtn()?.getAttribute('aria-disabled')).toBe('true');
    expect(stepBtn().disabled).toBe(true);
    expect(stopBtn().getAttribute('aria-disabled')).not.toBe('true');

    pauseBtn()!.click();
    expect(m.calls.pause).toEqual([runTarget]);

    // Switch to paused state where resume & step are enabled
    m.paused.set(true);
    m.status.set(onlineStatus({ run: 'paused', run_id: 'r1', file: 'sim.yaml' }));
    m.setControl('pause', {
      ok: false,
      reason: { code: 'paused', message: 'paused' },
      caution: null,
    });
    m.setControl('resume', { ok: true, reason: null, caution: null });
    m.setControl('step', { ok: true, reason: null, caution: null, min_ms: 5, max_ms: 1000 });
    await fixture.whenStable();

    expect(pauseBtn()?.getAttribute('aria-disabled')).toBe('true');
    expect(resumeBtn()?.getAttribute('aria-disabled')).not.toBe('true');
    expect(stepBtn().disabled).toBe(false);

    // Invalid step disables submit and does not send
    stepInput().value = '2';
    stepInput().dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(m.stepText()).toBe('2');
    expect(stepInput().getAttribute('aria-invalid')).toBe('true');
    expect(stepBtn().disabled).toBe(true);
    stepInput().form!.requestSubmit();
    expect(m.calls.step).toEqual([]);

    // Full-width digits within min_ms..max_ms submit cleanly and update SimulationTime.stepText
    stepInput().value = '２５０';
    stepInput().dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(m.stepText()).toBe('２５０');
    expect(stepInput().getAttribute('aria-invalid')).toBe('false');
    expect(stepBtn().disabled).toBe(false);
    let prevented = false;
    stepInput().form!.addEventListener('submit', (e) => (prevented = e.defaultPrevented));
    stepInput().form!.requestSubmit();
    expect(prevented).toBe(true);
    expect(m.calls.step).toEqual([{ ms: 250, target: runTarget }]);

    resumeBtn()!.click();
    expect(m.calls.resume).toEqual([runTarget]);

    stopBtn().click();
    expect(m.calls.stop).toBe(1);
  });

  it('shows handover Max speed warning chip only when handed over + paused + Max and switches to 1x on click without auto-sending', async () => {
    const runTarget = { run_id: 'r3', instance: 'i3' };
    m.target.set(runTarget);
    m.status.set(onlineStatus({ run: 'paused', run_id: 'r3', file: 'sim.yaml' }));
    m.paused.set(true);
    m.speed.set('max');
    m.setControl('speed', {
      ok: true,
      reason: null,
      caution: null,
      min: 0.5,
      max: 10,
      fastest: true,
    });
    const handedOverSession = {
      id: 'r3',
      state: 'running',
      launcher: { running: true },
      result: null,
      scenario: {
        file: 'scenarios/a.yaml',
        name: 'a',
        status: 'passed',
        handedOver: true,
        overAtMs: 500,
      },
      launcherState: {
        paused: true,
        handed_over: true,
        scenario: true,
      },
    } as unknown as SessionView;
    m.session.set(handedOverSession);

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    // Must not auto-send POST /api/time on mount/state change
    expect(m.calls.setSpeed).toEqual([]);
    expect(query(element, 'header-handover-speed-warn')).not.toBeNull();

    const switchBtn = query(element, 'header-handover-speed-1x') as HTMLButtonElement;
    expect(switchBtn).not.toBeNull();
    switchBtn.click();
    expect(m.calls.setSpeed).toEqual([{ value: 1, target: runTarget }]);

    // Once speed changes to 1x, warning chip hides
    m.speed.set(1);
    await fixture.whenStable();
    expect(query(element, 'header-handover-speed-warn')).toBeNull();

    // Back to max, but 1x disabled (min=2): warning chip hides
    m.speed.set('max');
    m.setControl('speed', {
      ok: true,
      reason: null,
      caution: null,
      min: 2,
      max: 10,
      fastest: true,
    });
    await fixture.whenStable();
    expect(query(element, 'header-handover-speed-warn')).toBeNull();

    // Re-enable 1x, then resume (paused=false): warning chip hides
    m.setControl('speed', {
      ok: true,
      reason: null,
      caution: null,
      min: 0.5,
      max: 10,
      fastest: true,
    });
    await fixture.whenStable();
    expect(query(element, 'header-handover-speed-warn')).not.toBeNull();

    m.paused.set(false);
    await fixture.whenStable();
    expect(query(element, 'header-handover-speed-warn')).toBeNull();

    // Ended session (result non-null) never shows warning chip
    m.paused.set(true);
    m.session.set({
      ...handedOverSession,
      result: { outcome: 'passed', result: 'passed' },
    } as unknown as SessionView);
    await fixture.whenStable();
    expect(query(element, 'header-handover-speed-warn')).toBeNull();
  });

  it('renders #run-outcome as a compact 28px indicator with title and tooltip status text', async () => {
    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const pill = () => query(element, 'outcome') as HTMLElement;
    const tooltip = () => pill().querySelector('.status-tooltip') as HTMLElement;
    const mark = () => pill().querySelector('.pill-mark') as HTMLElement;

    expect(pill().tabIndex).toBe(0);
    expect(getComputedStyle(pill()).inlineSize).toBe('28px');
    expect(getComputedStyle(pill()).blockSize).toBe('27px');
    expect(mark().textContent).toBe('○');
    expect(pill().getAttribute('title')).toBe('まだ実行していません。');
    expect(tooltip().textContent).toBe('まだ実行していません。');

    m.status.set(onlineStatus({ run: 'running', run_id: 'r1', file: 'sim.yaml' }));
    await fixture.whenStable();
    expect(pill().getAttribute('data-tone')).toBe('active');
    expect(mark().textContent).toBe('●');
    expect(pill().getAttribute('title')).toBe('実行中');
    expect(tooltip().textContent).toBe('実行中');

    m.status.set(
      onlineStatus({
        run: 'ended',
        run_id: 'r1',
        file: 'sim.yaml',
        result: { end: 'completed', scenario: null, ok: true, message: 'passed' },
      }),
    );
    await fixture.whenStable();
    expect(pill().getAttribute('data-tone')).toBe('good');
    expect(mark().textContent).toBe('✓');
    expect(pill().getAttribute('title')).toBe('成功');
    expect(tooltip().textContent).toBe('成功');
    expect(getComputedStyle(pill()).inlineSize).toBe('28px');
  });
});

describe('ControlBar FreeRun toggle and fixed Stop label', () => {
  // 開始時に意図から何を落とすかは RunCommands の仕事（下の「本物の RunCommands」の試験と run-commands.spec.ts）。
  // ここは、ボタンが偽の RunCommands の状態をどう映し、押すと何を呼ぶかだけを見る。
  it('toggles the FreeRun button (including while running for next launch) and keeps the Stop label fixed', async () => {
    const { m, fixture, el } = await mountControlBar({
      draft: { file: 'sim.yaml', scenario: 'scenarios/a.yaml', freeRun: false },
      controls: { start: OK_CONTROL },
    });
    const freeRunBtn = el.querySelector('[data-testid="header-freerun"]') as HTMLButtonElement;
    const stopBtn = el.querySelector('[data-testid="stop"]') as HTMLButtonElement;

    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('false');
    expect(freeRunBtn.disabled).toBe(false);
    expect(freeRunBtn.getAttribute('title')).toBe(
      'シナリオ選択中 — クリックでフリーランに切り替え',
    );

    freeRunBtn.click();
    await fixture.whenStable();
    expect(m.calls.setFreeRun).toEqual([true]);
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
    expect(freeRunBtn.disabled).toBe(false);
    expect(freeRunBtn.getAttribute('title')).toBe('フリーラン上書き中 — クリックでシナリオに戻す');

    // While stopping in FreeRun: stays lit (aria-pressed=true) and editable for next launch (D7), Stop label stays fixed
    m.status.set(onlineStatus({ run: 'stopping', run_id: 'r1', file: 'sim.yaml' }));
    m.setControl('stop', {
      reason: { code: 'already-stopping', message: 'already stopping' },
    });
    await fixture.whenStable();
    expect(freeRunBtn.disabled).toBe(false);
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
    expect(stopBtn.textContent).toContain('停止');
    expect(stopBtn.textContent).not.toContain('止めています');
    expect(stopBtn.getAttribute('title')).toBe('停止を要求しました。');

    // Toggle FreeRun OFF while running edits next-run draft without touching active run (D7)
    freeRunBtn.click();
    await fixture.whenStable();
    expect(m.calls.setFreeRun).toEqual([true, false]);
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('false');

    // When no scenario is selected at all -> effectiveFreeRun=true, disabled=true, and stays glowing
    m.draftSnapshot.set(makeDraftSnapshot({ file: 'sim.yaml', scenario: null }));
    await fixture.whenStable();
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
    expect(freeRunBtn.disabled).toBe(true);
    expect(Number(getComputedStyle(freeRunBtn).opacity)).toBeGreaterThanOrEqual(0.95);
    expect(freeRunBtn.getAttribute('title')).toBe('フリーラン（シナリオ未選択）');
  });
});

describe('ControlBar LaunchDraft + SpeedPreference integration with real RunCommands off /run', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function mountControlBar() {
    const httpEx = new Map((await httpExamples()).map((e) => [e.name, e]));
    const wsEx = new Map((await webSocketExamples()).map((e) => [e.name, e.server]));
    const fake = new FakeWebSockets();

    await TestBed.configureTestingModule({
      imports: [ControlBar],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SOCKET_FACTORY, useValue: fake.factory },
        { provide: ACTION_GUARD, useValue: 0 },
      ],
    }).compileComponents();

    const http = TestBed.inject(HttpTestingController);
    const runCommands = TestBed.inject(RunCommands);
    const fixture = TestBed.createComponent(ControlBar);
    const element = fixture.nativeElement as HTMLElement;
    TestBed.tick();
    http.expectOne('api/configs').flush({
      root: '/root',
      files: [{ path: 'sim.yaml', simulation: true, modified: '', size: 10 }],
      truncated: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    for (const req of http.match((r) => r.url.startsWith('api/scenarios'))) {
      req.flush({
        file: 'sim.yaml',
        directory: 'scenarios',
        found: true,
        scenarios: [{ name: 'a', path: 'scenarios/a.yaml', title: null }],
        truncated: false,
      });
    }

    // Bring Front online so idle controls and auto-check are enabled
    fake.last().open();
    fake.last().send((wsEx.get('ws-pass') ?? [])[0]);
    fake.last().send((wsEx.get('ws-pass') ?? [])[1]);
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    TestBed.tick();

    const speedBtn = (id: string) =>
      element.querySelector(`[data-testid="header-speed-${id}"]`) as HTMLButtonElement;
    const startBtn = () => element.querySelector('[data-testid="start"]') as HTMLButtonElement;
    const freeRunBtn = () =>
      element.querySelector('[data-testid="header-freerun"]') as HTMLButtonElement;

    const passDraftCheck = async () => {
      const checked = runCommands.draft.check();
      for (const req of http.match('api/check')) {
        req.flush(httpEx.get('check-passed')?.response as object);
      }
      await checked;
      TestBed.tick();
    };

    return {
      httpEx,
      wsEx,
      fake,
      http,
      runCommands,
      speedBtn,
      startBtn,
      freeRunBtn,
      passDraftCheck,
    };
  }

  it('applies SpeedPreference on start off /run and preserves preferred speed after start (D7)', async () => {
    const { httpEx, http, runCommands, speedBtn, startBtn, passDraftCheck } =
      await mountControlBar();

    runCommands.draft.update({ variant: 'fast', scenario: 'scenarios/a.yaml', case: 'c1' });
    await passDraftCheck();
    expect(speedBtn('1').getAttribute('aria-pressed')).toBe('true');

    speedBtn('2').click();
    await passDraftCheck();
    expect(runCommands.speedView().preferred).toBe(2);
    expect(speedBtn('2').getAttribute('aria-pressed')).toBe('true');
    expect(speedBtn('1').getAttribute('aria-pressed')).toBe('false');

    startBtn().click();
    const firstRun = http.expectOne('api/run');
    expect(firstRun.request.body).toEqual({
      file: 'sim.yaml',
      disable: [],
      variant: 'fast',
      speed: 2,
      scenario: 'scenarios/a.yaml',
      case: 'c1',
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    // Preferred speed MUST NOT be cleared on start (D7)
    expect(runCommands.speedView().preferred).toBe(2);
    firstRun.flush(httpEx.get('run')?.response as object);
  });

  it('applies both FreeRun and SpeedPreference off /run while preserving scenario in draft (D6/D7)', async () => {
    const { httpEx, http, runCommands, speedBtn, startBtn, freeRunBtn, passDraftCheck } =
      await mountControlBar();

    runCommands.draft.update({ variant: 'fast', scenario: 'scenarios/a.yaml', case: 'c1' });
    TestBed.tick();
    freeRunBtn().click();
    speedBtn('max').click();
    await passDraftCheck();
    expect(speedBtn('max').getAttribute('aria-pressed')).toBe('true');

    startBtn().click();
    const secondRun = http.expectOne('api/run');
    expect(secondRun.request.body).toEqual({
      file: 'sim.yaml',
      disable: [],
      variant: 'fast',
      speed: 'max',
      if_current: { instance: '0123456789abcdef', run_id: null },
    });
    expect(runCommands.speedView().preferred).toBe('max');
    expect(runCommands.draftSnapshot().selection.scenario).toBe('scenarios/a.yaml');
    secondRun.flush(httpEx.get('run')?.response as object);
  });

  it('does not leak another screen ended session speed into SpeedPreference off /run (D7)', async () => {
    const { httpEx, wsEx, fake, http, runCommands, speedBtn, startBtn, passDraftCheck } =
      await mountControlBar();

    const baseSession = ((wsEx.get('ws-pass') ?? [])[3] as { session: Record<string, unknown> })
      .session;
    fake.last().send({
      type: 'session',
      stream_seq: 10,
      session: {
        ...baseSession,
        id: 'ended-1',
        file: 'sim.yaml',
        speed: 5,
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
        intent: { variant: 'small', speed: 5 },
        result: {
          vehicle_sil_run: 3,
          file: 'sim.yaml',
          result: 'passed',
          end: 'completed',
          ok: true,
          simulation: 'ended',
          interrupted_by: null,
          errors: 0,
          warnings: 0,
          notes: 0,
          participants: [],
          findings: [],
          timing: null,
          scenario: null,
        },
      },
    });
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await passDraftCheck();
    // Another screen's speed (5x) does NOT overwrite idle effective speed (default 1x)
    expect(speedBtn('1').getAttribute('aria-pressed')).toBe('true');
    expect(runCommands.speedView().preferred).toBeNull();

    speedBtn('5').click();
    await passDraftCheck();
    expect(speedBtn('5').getAttribute('aria-pressed')).toBe('true');

    startBtn().click();
    const thirdRun = http.expectOne('api/run');
    expect(thirdRun.request.body).toEqual({
      file: 'sim.yaml',
      disable: [],
      speed: 5,
      if_current: { instance: '0123456789abcdef', run_id: 'ended-1' },
    });
    expect(runCommands.speedView().preferred).toBe(5);
    thirdRun.flush(httpEx.get('run')?.response as object);
  });
});

describe('ControlBar operational resilience, force stop, real-time lock, monitor disconnect, and staging', () => {
  it('renders global crash alert strip with inline stderr tail toggle, dismisses, and reappears on new session', async () => {
    const { m, fixture, el } = await mountControlBar({
      status: {
        run: 'ended',
        run_id: 'r1',
        file: 'sim.yaml',
        result: { end: 'failed', scenario: null, ok: false, message: 'failed' },
      },
      controls: { start: OK_CONTROL },
    });
    m.session.set({
      id: 'r1',
      file: 'sim.yaml',
      participants: [
        {
          name: 'Engine',
          state: 'failed',
          exitCode: 139,
          signal: null,
          failure: 'process_ended',
          message:
            "participant 'Engine' exited with code 139: the lines [Engine] above show what it wrote",
          stopRequested: false,
          manual: false,
        },
      ],
      findings: [],
      problems: [{ code: 'launcher-stderr', message: 'the launcher wrote: fatal panic line' }],
      logs: [{ seq: 1, key: '1', source: 'Engine', line: 'segfault at 0x0' }],
      result: null,
      launcher: {
        running: false,
        mode: 'cold',
        processAlive: false,
        exitCode: 1,
        signal: null,
        silentSeconds: null,
      },
    } as unknown as SessionView);
    await fixture.whenStable();

    const strip = () => el.querySelector('[data-testid="global-crash-alert"]');
    expect(strip()).not.toBeNull();
    expect(el.querySelector('[data-testid="crash-alert-summary"]')?.textContent).toContain(
      "participant 'Engine'",
    );
    const detailEl = el.querySelector('[data-testid="crash-alert-detail"]');
    expect(detailEl?.getAttribute('lang')).toBe('en');
    expect(detailEl?.textContent).not.toContain('the lines [Engine] above');
    expect(detailEl?.textContent).toContain('check the Logs tab for [Engine] output');
    expect(el.querySelector('[data-testid="crash-alert-tail"]')).toBeNull();

    // 1-click inline stderr/log tail disclosure
    (el.querySelector('[data-testid="crash-alert-toggle"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    const tail = el.querySelector('[data-testid="crash-alert-tail"]');
    expect(tail?.textContent).toContain('fatal panic line');
    expect(tail?.textContent).toContain('[Engine] segfault at 0x0');

    // Dismiss hides for this session key, then reappears on a new crashed session
    (el.querySelector('[data-testid="crash-alert-dismiss"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(strip()).toBeNull();

    m.status.update((s) => ({ ...s, run_id: 'r2' }));
    m.session.update((s) => ({ ...(s as SessionView), id: 'r2' }));
    await fixture.whenStable();
    expect(strip()).not.toBeNull();
  });

  it('exposes direct Force stop for active manual participants, external time-policy badge, disconnect & start, and staged parameter pill', async () => {
    const runTarget = { run_id: 'r9', instance: 'inst-9' };
    const { m, fixture, el } = await mountControlBar({
      status: { file: 'sim.yaml' },
      target: runTarget,
      speed: 1,
      paused: false,
      draft: {
        file: 'connect.yaml',
        timeLock: {
          locked: true,
          because: ['ETH_EXT'],
          reason: { code: 'outside-real-time', message: 'real-time lock active (ETH_EXT)' },
        },
      },
      staged: new Map([['Engine.engine.mode', 1]]),
      controls: {
        start: {
          reason: {
            code: 'already-running',
            message:
              'an external CAN monitor is active: disconnect it before starting a simulation',
          },
        },
      },
    });

    // 1. Explicit external time-policy badge visible from SpeedPreference.realTimeLock with reason
    const lockBadge = el.querySelector('[data-testid="header-realtime-lock"]');
    expect(lockBadge?.textContent).toContain('一時停止・ステップ不可');
    expect(lockBadge?.textContent).toContain('ETH_EXT');
    expect(lockBadge?.getAttribute('title')).toContain('real-time lock active (ETH_EXT)');

    // 2. 1-click Disconnect external monitor & Start action visible and dispatches cleanly
    const disconnectBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="disconnect-monitor-and-start"]',
    )!;
    expect(disconnectBtn).not.toBeNull();
    expect(disconnectBtn.textContent).toContain('外部モニターを切断して開始');
    disconnectBtn.click();
    expect(m.calls.disconnectAndStart).toBe(1);

    // 3. Staged Step-0 parameter count pill, tooltip, & clear button (idle vs active)
    const stagedPill = el.querySelector('[data-testid="header-staged-params"]');
    expect(el.querySelector('[data-testid="header-staged-count"]')?.textContent).toContain(
      '次回 Step-0: 1 件',
    );
    expect(stagedPill?.getAttribute('title')).toContain(
      '次回実行時の t=0 に自動適用されます: Engine.engine.mode=1',
    );
    (el.querySelector('[data-testid="header-staged-clear"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(m.calls.clearStaged).toBe(1);
    expect(el.querySelector('[data-testid="header-staged-params"]')).toBeNull();

    // 4. Direct Force stop exposed when manual participant remains active
    m.status.set(onlineStatus({ run: 'waiting', run_id: 'r9', file: 'manual.yaml' }));
    m.setControl('force_stop', {
      reason: { code: 'not-stopping', message: 'ask for stop first' },
    });
    m.session.set({
      id: 'r9',
      state: 'running',
      file: 'manual.yaml',
      participants: [{ name: 'Dashboard', state: 'manual', manual: true, failure: null }],
      findings: [],
      problems: [],
      logs: [],
      result: null,
      stopRequests: 0,
      launcher: {
        running: true,
        mode: 'cold',
        processAlive: true,
        exitCode: null,
        signal: null,
        silentSeconds: null,
      },
    } as unknown as SessionView);
    await fixture.whenStable();

    const forceBtn = el.querySelector<HTMLButtonElement>('[data-testid="force-stop"]');
    expect(forceBtn).not.toBeNull();
    expect(forceBtn!.textContent).toContain('強制停止');

    // While running with staged parameters, pill clearly marks next-run reservation and read-only lock
    m.staged.set(new Map([['Engine.engine.mode', 2]]));
    await fixture.whenStable();
    expect(el.querySelector('[data-testid="header-staged-count"]')?.textContent).toContain(
      '次回 Step-0: 1 件（ロック中）',
    );
    expect(
      el.querySelector('[data-testid="header-staged-params"]')?.getAttribute('title'),
    ).toContain('実行中は変更・クリアできません');
    expect(
      el.querySelector<HTMLButtonElement>('[data-testid="header-staged-clear"]')?.disabled,
    ).toBe(true);

    const dialogAnswer = new Subject<boolean>();
    vi.spyOn(TestBed.inject(MatDialog), 'open').mockReturnValue({
      afterClosed: () => dialogAnswer,
      close: vi.fn(),
    } as never);
    forceBtn!.click();
    dialogAnswer.next(true);
    dialogAnswer.complete();
    expect(m.calls.forceStop).toEqual([runTarget]);
  });

  it('surfaces action failure and disconnect-monitor error off /run and deduplicates both on /run', async () => {
    const { m, fixture, el } = await mountControlBar({
      status: { file: 'forever.yaml' },
      draft: { file: 'forever.yaml', scenario: 'scenarios/throttle.yaml' },
      onRunPage: false,
      staged: new Map([['Engine.engine.mode', 1]]),
      controls: { start: OK_CONTROL },
      failure: {
        op: 'start',
        problem: {
          code: 'staged-parameters-with-scenario',
          message: 'シナリオ実行では Step-0 予約済みパラメーターを併用できません。',
        },
        localized: true,
      },
      disconnectStartError: 'monitor disconnect timed out',
    });

    // Off /run: both banners render in app-control-bar, with 1-click clear-staged button
    expect(el.querySelector('[data-testid="disconnect-monitor-error"]')?.textContent).toContain(
      'monitor disconnect timed out',
    );
    const actionErr = el.querySelector('[data-testid="header-action-error"]');
    expect(actionErr?.textContent).toContain('併用できません');
    expect(el.querySelector('[data-testid="header-action-error-clear-staged"]')).not.toBeNull();

    // On /run: both banners are suppressed in app-control-bar to avoid duplicating run-page banners
    m.onRunPage.set(true);
    await fixture.whenStable();
    expect(el.querySelector('[data-testid="disconnect-monitor-error"]')).toBeNull();
    expect(el.querySelector('[data-testid="header-action-error"]')).toBeNull();

    // Returning off /run restores the banner; the clear-staged button asks RunCommands to clear
    m.onRunPage.set(false);
    await fixture.whenStable();
    (
      el.querySelector('[data-testid="header-action-error-clear-staged"]') as HTMLButtonElement
    ).click();
    expect(m.calls.clearStaged).toBe(1);
  });

  it('arms Force stop immediately without an 800 ms guard delay', async () => {
    const runTarget = { run_id: 'r10', instance: 'inst-10' };
    const { el } = await mountControlBar(
      {
        status: { run: 'stopping', run_id: 'r10', file: 'sim.yaml' },
        target: runTarget,
        speed: 1,
        paused: false,
        session: {
          id: 'r10',
          state: 'running',
          file: 'sim.yaml',
          participants: [],
          findings: [],
          problems: [],
          logs: [],
          result: null,
          stopRequests: 1,
          launcher: {
            running: true,
            mode: 'cold',
            processAlive: true,
            exitCode: null,
            signal: null,
            silentSeconds: null,
          },
        } as unknown as SessionView,
        controls: { force_stop: OK_CONTROL },
      },
      800,
    );
    const forceBtn = el.querySelector<HTMLButtonElement>('[data-testid="force-stop"]');
    expect(forceBtn).not.toBeNull();
    expect(forceBtn!.getAttribute('data-armed')).toBe('true');
    expect(forceBtn!.getAttribute('aria-disabled')).toBeNull();
  });

  it('disables reset and step input and suppresses stale time, lag warning, and crash strip while rejected', async () => {
    const runTarget = { run_id: 'r11', instance: 'inst-11' };
    const crashedSession = {
      id: 'r11',
      state: 'ended',
      file: 'sim.yaml',
      participants: [],
      findings: [],
      problems: [{ code: 'launcher-stderr', message: 'the launcher wrote: killed' }],
      logs: [],
      result: null,
      stopRequests: 0,
      launcher: {
        running: false,
        mode: 'cold',
        processAlive: false,
        exitCode: null,
        signal: 9,
        silentSeconds: null,
      },
    } as unknown as SessionView;
    const { m, fixture, el } = await mountControlBar({
      status: {
        link: 'online',
        run: 'crashed',
        run_id: 'r11',
        target: runTarget,
        file: 'sim.yaml',
        result: { end: 'crashed', scenario: null, ok: false, message: 'crashed' },
      },
      target: runTarget,
      session: crashedSession,
      controls: {
        start: { ok: true, reason: null },
        stop: { ok: false, reason: { code: 'not-running', message: 'no run' } },
      },
    });
    m.simMs.set(805);
    m.paced.set(true);
    m.behind.set(true);
    m.lateness.set({ lateSteps: 1, maxLateMs: 5, slippedMs: 5, lateMs: 0 });
    m.stepText.set('250');
    await fixture.whenStable();

    const resetBtn = el.querySelector<HTMLButtonElement>('[data-testid="reset-run"]')!;
    const stepInput = el.querySelector<HTMLInputElement>('[data-testid="header-step-ms"]')!;
    const stepField = stepInput.closest('.step-field') as HTMLElement;
    const lag = el.querySelector<HTMLElement>('[data-testid="header-lag"]')!;
    const simTime = el.querySelector<HTMLElement>('[data-testid="header-sim-time"]')!;

    // Online: reset and step input enabled, time/lag/crash alert visible.
    expect(resetBtn.disabled).toBe(false);
    expect(stepInput.disabled).toBe(false);
    expect(simTime.textContent).toContain('0.805 s');
    expect(lag.textContent).toContain('0 ms');
    expect(lag.getAttribute('data-behind')).toBe('true');
    expect(el.querySelector('[data-testid="global-crash-alert"]')).not.toBeNull();

    // Offline: reset disabled (requires online), step input stays editable, crash alert preserved.
    m.status.update((s) => ({ ...s, link: 'offline' }));
    await fixture.whenStable();
    expect(resetBtn.disabled).toBe(true);
    expect(stepInput.disabled).toBe(false);
    expect(el.querySelector('[data-testid="global-crash-alert"]')).not.toBeNull();

    // Rejected: reset and step input disabled (value preserved), stale time/lag/warning/crash suppressed.
    const rejectedReason = { code: 'rejected', message: 'the server refused the token' };
    m.status.update((s) => ({ ...s, link: 'rejected', problem: rejectedReason }));
    m.setControl('start', { ok: false, reason: rejectedReason });
    m.setControl('stop', { ok: false, reason: rejectedReason });
    await fixture.whenStable();

    expect(resetBtn.disabled).toBe(true);
    expect(stepInput.disabled).toBe(true);
    expect(stepInput.value).toBe('250');
    expect(getComputedStyle(stepField).opacity).toBe('0.45');
    expect(simTime.textContent).toContain('—');
    expect(el.querySelector('[data-testid="sim-time"]')).toBeNull();
    expect(lag.textContent).toContain('—');
    expect(lag.getAttribute('data-behind')).toBe('false');
    expect(lag.querySelector('.warn-mark')).toBeNull();
    expect(el.querySelector('[data-testid="global-crash-alert"]')).toBeNull();
    expect(el.querySelector('[data-testid="stop"]')?.getAttribute('title')).toBe(
      '接続が拒否されたため、このタブでは操作できません。',
    );
    // Stored signals remain unchanged.
    expect(m.simMs()).toBe(805);
    expect(m.stepText()).toBe('250');
    expect(m.session()).toBe(crashedSession);
  });
});
