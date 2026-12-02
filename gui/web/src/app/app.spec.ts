import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { MatSidenavContent } from '@angular/material/sidenav';
import {
  ConnectionState,
  FrontStatus,
  RunTarget,
  SessionView,
  Speed,
} from '@vehicle-sil/gui-client';
import { App } from './app';
import { Layout, WidthClass } from './core/layout/layout';
import { RunCommands } from './core/session/run-commands';
import { ServerConnection } from './core/session/server-connection';
import { SimulationTime } from './core/session/simulation-time';
import { THEME_STORAGE_KEY } from './core/theme/theme-choice';

describe('App', () => {
  const widthClass = signal<WidthClass>('wide');
  const simMs = signal<number | null>(null);
  const speed = signal<Speed>(null);
  const actualSpeed = signal<number | null>(null);
  const paused = signal<boolean | null>(null);
  const paced = signal(false);
  const behind = signal(false);
  const lateness = signal<{
    lateSteps: number;
    maxLateMs: number;
    slippedMs: number;
    lateMs: number;
  } | null>(null);
  const speedControl = signal({
    ok: false,
    reason: { code: 'not-running', message: 'not running' } as {
      code: string;
      message: string;
    } | null,
    caution: null,
    min: 0.01,
    max: 1000,
    fastest: true,
  });
  const startControl = signal({ ok: false, reason: null, caution: null });
  const stopControl = signal({ ok: false, reason: null, caution: null });
  const pauseControl = signal({ ok: false, reason: null, caution: null });
  const resumeControl = signal({ ok: false, reason: null, caution: null });
  const stepControl = signal({ ok: false, reason: null, caution: null, min_ms: 1, max_ms: 10_000 });
  const launchDraft = signal<{
    file: string | null;
    intent: Record<string, unknown>;
    pageBlocked: boolean;
  } | null>(null);
  const target = signal<RunTarget | null>(null);
  const connectionState = signal<ConnectionState>('open');
  const session = signal<SessionView | null>(null);
  const status = signal<FrontStatus>({
    link: 'online',
    run: 'none',
    file: null,
    result: null,
    problem: null,
  });
  const starting = signal(false);
  let setSpeedCalls: { value: number | 'max'; target: RunTarget | null | undefined }[];
  let startCalls: { intent: Record<string, unknown>; file: string }[];
  let stopCount: number;
  let pauseTargets: (RunTarget | null | undefined)[];
  let resumeTargets: (RunTarget | null | undefined)[];
  let stepCalls: { ms: number; target: RunTarget | null | undefined }[];

  beforeEach(async () => {
    localStorage.removeItem(THEME_STORAGE_KEY);
    document.querySelector('meta[name="color-scheme"]')?.remove();
    widthClass.set('wide');
    simMs.set(null);
    speed.set(null);
    actualSpeed.set(null);
    paused.set(null);
    paced.set(false);
    behind.set(false);
    lateness.set(null);
    speedControl.set({
      ok: false,
      reason: { code: 'not-running', message: 'not running' },
      caution: null,
      min: 0.01,
      max: 1000,
      fastest: true,
    });
    startControl.set({ ok: false, reason: null, caution: null });
    stopControl.set({ ok: false, reason: null, caution: null });
    pauseControl.set({ ok: false, reason: null, caution: null });
    resumeControl.set({ ok: false, reason: null, caution: null });
    stepControl.set({ ok: false, reason: null, caution: null, min_ms: 1, max_ms: 10_000 });
    launchDraft.set(null);
    target.set(null);
    connectionState.set('open');
    session.set(null);
    status.set({ link: 'online', run: 'none', file: null, result: null, problem: null });
    starting.set(false);
    setSpeedCalls = [];
    startCalls = [];
    stopCount = 0;
    pauseTargets = [];
    resumeTargets = [];
    stepCalls = [];

    const controlsFn = () => ({
      start: startControl(),
      stop: stopControl(),
      pause: pauseControl(),
      resume: resumeControl(),
      step: stepControl(),
      speed: speedControl(),
    });
    const mockTime = {
      target,
      simMs,
      speed,
      actualSpeed,
      paused,
      paced,
      behind,
      lateness,
      controls: controlsFn,
      pause: (runTarget?: RunTarget | null) => {
        pauseTargets.push(runTarget);
        return Promise.resolve();
      },
      resume: (runTarget?: RunTarget | null) => {
        resumeTargets.push(runTarget);
        return Promise.resolve();
      },
      step: (ms: number, runTarget?: RunTarget | null) => {
        stepCalls.push({ ms, target: runTarget });
        return Promise.resolve();
      },
      setSpeed: (value: number | 'max', runTarget?: RunTarget | null) => {
        setSpeedCalls.push({ value, target: runTarget });
        return Promise.resolve();
      },
    };
    const mockRunCommands = {
      status,
      starting,
      controls: controlsFn,
      launchDraft,
      start: (intent: Record<string, unknown>, file: string) => {
        startCalls.push({ intent, file });
      },
      stop: () => {
        stopCount += 1;
      },
    };
    const mockServer = { connectionState, session };

    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        { provide: Layout, useValue: { widthClass } },
        { provide: SimulationTime, useValue: mockTime },
        { provide: RunCommands, useValue: mockRunCommands },
        { provide: ServerConnection, useValue: mockServer },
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
    target.set(runTarget);
    status.set({ link: 'online', run: 'running', file: 'sim.yaml', result: null, problem: null });
    paused.set(false);
    simMs.set(12345);
    speed.set(1);
    actualSpeed.set(0.98);
    lateness.set({ lateSteps: 2, maxLateMs: 14, slippedMs: 22, lateMs: 7 });
    behind.set(true);
    speedControl.set({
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

    expect(query(element, 'header-sim-time')?.textContent).toContain('12.345 s');
    expect(query(element, 'header-actual-speed')?.textContent).toContain('0.98x');
    expect(query(element, 'header-lag')?.textContent).toContain('7 ms');
    expect(query(element, 'header-lag')?.getAttribute('data-behind')).toBe('true');
    expect(query(element, 'header-run-status')?.textContent).toContain('実行中');
    expect(query(element, 'header-speed-1')?.getAttribute('aria-pressed')).toBe('true');

    const speed2Btn = query(element, 'header-speed-2') as HTMLButtonElement;
    expect(speed2Btn.disabled).toBe(false);
    speed2Btn.click();
    expect(setSpeedCalls).toEqual([{ value: 2, target: runTarget }]);

    const maxBtn = query(element, 'header-speed-max') as HTMLButtonElement;
    maxBtn.click();
    expect(setSpeedCalls[1]).toEqual({ value: 'max', target: runTarget });
  });

  it('gates header-run-status on FrontStatus.link even after WebSocket opens', async () => {
    connectionState.set('open');
    status.set({ link: 'connecting', run: 'none', file: null, result: null, problem: null });

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const pill = () => query(element, 'header-run-status');
    expect(pill()?.textContent).toContain('接続中');
    expect(pill()?.getAttribute('data-tone')).toBe('muted');

    for (const link of ['offline', 'rejected', 'incompatible'] as const) {
      status.set({ link, run: 'running', file: 'sim.yaml', result: null, problem: null });
      await fixture.whenStable();
      expect(pill()?.textContent).toContain('未接続');
      expect(pill()?.getAttribute('data-tone')).toBe('warn');
    }

    status.set({ link: 'online', run: 'none', file: null, result: null, problem: null });
    await fixture.whenStable();
    expect(pill()?.textContent).toContain('待機中');
  });

  it('gates header-lag display on paced or behind so unpaced Max speed does not show 0 ms', async () => {
    status.set({ link: 'online', run: 'running', file: 'sim.yaml', result: null, problem: null });
    speed.set('max');
    paced.set(false);
    behind.set(false);
    lateness.set({ lateSteps: 0, maxLateMs: 0, slippedMs: 0, lateMs: 0 });

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const lag = () => query(element, 'header-lag');
    expect(lag()?.textContent).toContain('—');
    expect(lag()?.textContent).not.toContain('0 ms');

    // Paced run shows lag even when 0 ms
    speed.set(1);
    paced.set(true);
    await fixture.whenStable();
    expect(lag()?.textContent).toContain('0 ms');

    // Switched back to unpaced Max after falling behind: keeps showing lag while behind is true
    speed.set('max');
    paced.set(false);
    behind.set(true);
    lateness.set({ lateSteps: 3, maxLateMs: 12, slippedMs: 25, lateMs: 9 });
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

  it('wires Tier 2 execution buttons (header-start, header-pause, header-step, header-stop) across states', async () => {
    const runTarget = { run_id: 'run-42', instance: 'inst-1' };
    target.set(runTarget);
    status.set({ link: 'online', run: 'none', file: 'sim.yaml', result: null, problem: null });
    launchDraft.set({ file: 'custom.yaml', intent: { variant: 'fast' }, pageBlocked: false });
    startControl.set({ ok: true, reason: null, caution: null });

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const startBtn = () => query(element, 'header-start') as HTMLButtonElement;
    const pauseBtn = () => query(element, 'header-pause') as HTMLButtonElement;
    const stepBtn = () => query(element, 'header-step') as HTMLButtonElement;
    const stopBtn = () => query(element, 'header-stop') as HTMLButtonElement;

    // Idle with ready draft: Start enabled, Pause/Step/Stop disabled
    expect(startBtn().disabled).toBe(false);
    expect(startBtn().textContent).toContain('開始');
    expect(pauseBtn().disabled).toBe(true);
    expect(stepBtn().disabled).toBe(true);
    expect(stopBtn().disabled).toBe(true);

    startBtn().click();
    expect(startCalls).toEqual([{ intent: { variant: 'fast' }, file: 'custom.yaml' }]);

    // Running state: Start disabled, Pause and Stop enabled
    startControl.set({ ok: false, reason: null, caution: null });
    stopControl.set({ ok: true, reason: null, caution: null });
    pauseControl.set({ ok: true, reason: null, caution: null });
    paused.set(false);
    status.set({
      link: 'online',
      run: 'running',
      file: 'custom.yaml',
      result: null,
      problem: null,
    });
    await fixture.whenStable();

    expect(startBtn().disabled).toBe(true);
    expect(pauseBtn().disabled).toBe(false);
    expect(stepBtn().disabled).toBe(true);
    expect(stopBtn().disabled).toBe(false);

    pauseBtn().click();
    expect(pauseTargets).toEqual([runTarget]);

    // Paused state: header-start switches to Resume and Step becomes enabled
    paused.set(true);
    status.set({ link: 'online', run: 'paused', file: 'custom.yaml', result: null, problem: null });
    pauseControl.set({ ok: false, reason: null, caution: null });
    resumeControl.set({ ok: true, reason: null, caution: null });
    stepControl.set({ ok: true, reason: null, caution: null, min_ms: 10, max_ms: 500 });
    await fixture.whenStable();

    expect(startBtn().disabled).toBe(false);
    expect(startBtn().textContent).toContain('再開');
    expect(pauseBtn().disabled).toBe(true);
    expect(stepBtn().disabled).toBe(false);
    expect(stopBtn().disabled).toBe(false);

    stepBtn().click();
    expect(stepCalls).toEqual([{ ms: 100, target: runTarget }]);

    startBtn().click();
    expect(resumeTargets).toEqual([runTarget]);

    stopBtn().click();
    expect(stopCount).toBe(1);
  });
});
