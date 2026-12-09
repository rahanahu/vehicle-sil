import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { MatDialog } from '@angular/material/dialog';
import { MatSidenavContent } from '@angular/material/sidenav';
import { Subject } from 'rxjs';
import {
  BATCH_MS,
  ConnectionState,
  FrontStatus,
  RunTarget,
  SessionView,
  Speed,
} from '@vehicle-sil/gui-client';
import { FakeWebSockets, httpExamples, webSocketExamples } from '@vehicle-sil/gui-client/testing';
import { App } from './app';
import { ControlBar } from './control-bar';
import { Layout, WidthClass } from './core/layout/layout';
import { SOCKET_FACTORY } from './core/session/gui-client';
import { RunCommands, withoutScenarioFields } from './core/session/run-commands';
import { ServerConnection } from './core/session/server-connection';
import { DEFAULT_STEP_MS, SimulationTime } from './core/session/simulation-time';
import { THEME_STORAGE_KEY } from './core/theme/theme-choice';
import { ACTION_GUARD } from './run/run-outcome';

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
  const stepText = signal(String(DEFAULT_STEP_MS));
  const notRunning = { code: 'not-running', message: 'not running' } as {
    code: string;
    message: string;
  } | null;
  const startControl = signal<{
    ok: boolean;
    reason: { code: string; message: string } | null;
    caution: { code: string; message: string } | null;
  }>({ ok: false, reason: null, caution: null });
  const pauseControl = signal({ ok: false, reason: notRunning, caution: null });
  const resumeControl = signal({ ok: false, reason: notRunning, caution: null });
  const stepControl = signal({
    ok: false,
    reason: notRunning,
    caution: null,
    min_ms: 1,
    max_ms: 60000,
  });
  const stopControl = signal({ ok: false, reason: notRunning, caution: null });
  const speedControl = signal({
    ok: false,
    reason: notRunning,
    caution: null,
    min: 0.01,
    max: 1000,
    fastest: true,
  });
  const launchDraft = signal<{
    file: string | null;
    intent: Record<string, unknown>;
    pageBlocked: boolean;
  } | null>(null);
  const draftSpeed = signal<number | 'max' | undefined>(undefined);
  const target = signal<RunTarget | null>(null);
  const connectionState = signal<ConnectionState>('open');
  const session = signal<SessionView | null>(null);
  const status = signal<FrontStatus>({
    link: 'online',
    run: 'none',
    run_id: null,
    file: null,
    result: null,
    problem: null,
  });
  const starting = signal(false);
  let setSpeedCalls: { value: number | 'max'; target: RunTarget | null | undefined }[];
  let startCalls: { intent: Record<string, unknown>; file: string }[];
  let pauseCalls: (RunTarget | null | undefined)[];
  let resumeCalls: (RunTarget | null | undefined)[];
  let stepCalls: { ms: number; target: RunTarget | null | undefined }[];
  let stopCalls: number;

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
    stepText.set(String(DEFAULT_STEP_MS));
    startControl.set({ ok: false, reason: null, caution: null });
    pauseControl.set({ ok: false, reason: notRunning, caution: null });
    resumeControl.set({ ok: false, reason: notRunning, caution: null });
    stepControl.set({ ok: false, reason: notRunning, caution: null, min_ms: 1, max_ms: 60000 });
    stopControl.set({ ok: false, reason: notRunning, caution: null });
    speedControl.set({
      ok: false,
      reason: notRunning,
      caution: null,
      min: 0.01,
      max: 1000,
      fastest: true,
    });
    launchDraft.set(null);
    draftSpeed.set(undefined);
    target.set(null);
    connectionState.set('open');
    session.set(null);
    status.set({
      link: 'online',
      run: 'none',
      run_id: null,
      file: null,
      result: null,
      problem: null,
    });
    starting.set(false);
    setSpeedCalls = [];
    startCalls = [];
    pauseCalls = [];
    resumeCalls = [];
    stepCalls = [];
    stopCalls = 0;

    const controls = () => ({
      start: startControl(),
      pause: pauseControl(),
      resume: resumeControl(),
      step: stepControl(),
      speed: speedControl(),
      stop: stopControl(),
    });
    const mockTime = {
      target,
      stepText,
      simMs,
      speed,
      actualSpeed,
      paused,
      paced,
      behind,
      lateness,
      controls,
      waiting: signal(false),
      failure: signal(null),
      answerTimeoutMs: 5000,
      pause: (runTarget?: RunTarget | null) => {
        pauseCalls.push(runTarget);
        return Promise.resolve();
      },
      resume: (runTarget?: RunTarget | null) => {
        resumeCalls.push(runTarget);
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
      controls,
      launchDraft,
      draftSpeed,
      setDraftSpeed: (value: number | 'max' | undefined) => {
        draftSpeed.set(value);
      },
      start: (intent: Record<string, unknown>, file: string) => {
        startCalls.push({ intent, file });
      },
      stop: () => {
        stopCalls += 1;
      },
    };
    const mockServer = { connectionState, session };

    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        { provide: ACTION_GUARD, useValue: 0 },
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
    status.set({
      link: 'online',
      run: 'running',
      run_id: 'r1',
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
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

    expect(query(element, 'sim-time')?.textContent).toContain('12.345 s');
    expect(query(element, 'header-actual-speed')?.textContent).toContain('0.98x');
    expect(query(element, 'header-lag')?.textContent).toContain('7 ms');
    expect(query(element, 'header-lag')?.getAttribute('data-behind')).toBe('true');
    expect(query(element, 'outcome')?.textContent).toContain('実行中');
    expect(query(element, 'header-speed-1')?.getAttribute('aria-pressed')).toBe('true');

    const speed2Btn = query(element, 'header-speed-2') as HTMLButtonElement;
    expect(speed2Btn.disabled).toBe(false);
    speed2Btn.click();
    expect(setSpeedCalls).toEqual([{ value: 2, target: runTarget }]);

    const maxBtn = query(element, 'header-speed-max') as HTMLButtonElement;
    maxBtn.click();
    expect(setSpeedCalls[1]).toEqual({ value: 'max', target: runTarget });
  });

  it('gates outcome pill on FrontStatus.link even after WebSocket opens', async () => {
    connectionState.set('open');
    status.set({
      link: 'connecting',
      run: 'none',
      run_id: null,
      file: null,
      result: null,
      problem: null,
    });

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const pill = () => query(element, 'outcome');
    expect(pill()?.textContent).toContain('接続中');
    expect(pill()?.getAttribute('data-tone')).toBe('muted');

    for (const link of ['offline', 'rejected', 'incompatible'] as const) {
      status.set({
        link,
        run: 'running',
        run_id: 'r1',
        file: 'sim.yaml',
        result: null,
        problem: null,
      });
      await fixture.whenStable();
      expect(pill()?.textContent).toContain('未接続');
      expect(pill()?.getAttribute('data-tone')).toBe('warn');
    }

    status.set({
      link: 'online',
      run: 'none',
      run_id: null,
      file: null,
      result: null,
      problem: null,
    });
    await fixture.whenStable();
    expect(pill()?.textContent).toContain('まだ実行していません。');
  });

  it('gates header-lag display on paced or behind so unpaced Max speed does not show 0 ms', async () => {
    status.set({
      link: 'online',
      run: 'running',
      run_id: 'r1',
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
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

  it('wires authoritative Tier 2 execution, transport, step input, and idle speed controls', async () => {
    const runTarget = { run_id: 'r2', instance: 'i2' };
    target.set(runTarget);
    status.set({
      link: 'online',
      run: 'none',
      run_id: null,
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    launchDraft.set({ file: 'custom.yaml', intent: { variant: 'fast' }, pageBlocked: false });
    startControl.set({ ok: true, reason: null, caution: null });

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
    expect(draftSpeed()).toBe('max');
    expect(query(element, 'header-speed-max')?.getAttribute('aria-pressed')).toBe('true');

    startBtn().click();
    // RunCommands.start() owns applying draftSpeed; ControlBar forwards the base launchDraft intent.
    expect(startCalls).toEqual([{ intent: { variant: 'fast' }, file: 'custom.yaml' }]);

    // Running state: Start aria-disabled, Pause and Stop enabled, Resume aria-disabled
    startControl.set({
      ok: false,
      reason: { code: 'already-running', message: 'running' },
      caution: null,
    });
    stopControl.set({ ok: true, reason: null, caution: null });
    pauseControl.set({ ok: true, reason: null, caution: null });
    resumeControl.set({
      ok: false,
      reason: { code: 'not-paused', message: 'running' },
      caution: null,
    });
    stepControl.set({
      ok: false,
      reason: { code: 'not-paused', message: 'running' },
      caution: null,
      min_ms: 5,
      max_ms: 1000,
    });
    status.set({
      link: 'online',
      run: 'running',
      run_id: 'r1',
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    await fixture.whenStable();

    expect(startBtn().getAttribute('aria-disabled')).toBe('true');
    expect(pauseBtn()?.getAttribute('aria-disabled')).not.toBe('true');
    expect(resumeBtn()?.getAttribute('aria-disabled')).toBe('true');
    expect(stepBtn().disabled).toBe(true);
    expect(stopBtn().getAttribute('aria-disabled')).not.toBe('true');

    pauseBtn()!.click();
    expect(pauseCalls).toEqual([runTarget]);

    // Switch to paused state where resume & step are enabled
    paused.set(true);
    status.set({
      link: 'online',
      run: 'paused',
      run_id: 'r1',
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    pauseControl.set({ ok: false, reason: { code: 'paused', message: 'paused' }, caution: null });
    resumeControl.set({ ok: true, reason: null, caution: null });
    stepControl.set({ ok: true, reason: null, caution: null, min_ms: 5, max_ms: 1000 });
    await fixture.whenStable();

    expect(pauseBtn()?.getAttribute('aria-disabled')).toBe('true');
    expect(resumeBtn()?.getAttribute('aria-disabled')).not.toBe('true');
    expect(stepBtn().disabled).toBe(false);

    // Invalid step disables submit and does not send
    stepInput().value = '2';
    stepInput().dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(stepText()).toBe('2');
    expect(stepInput().getAttribute('aria-invalid')).toBe('true');
    expect(stepBtn().disabled).toBe(true);
    stepInput().form!.requestSubmit();
    expect(stepCalls).toEqual([]);

    // Full-width digits within min_ms..max_ms submit cleanly and update SimulationTime.stepText
    stepInput().value = '２５０';
    stepInput().dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(stepText()).toBe('２５０');
    expect(stepInput().getAttribute('aria-invalid')).toBe('false');
    expect(stepBtn().disabled).toBe(false);
    let prevented = false;
    stepInput().form!.addEventListener('submit', (e) => (prevented = e.defaultPrevented));
    stepInput().form!.requestSubmit();
    expect(prevented).toBe(true);
    expect(stepCalls).toEqual([{ ms: 250, target: runTarget }]);

    resumeBtn()!.click();
    expect(resumeCalls).toEqual([runTarget]);

    stopBtn().click();
    expect(stopCalls).toBe(1);
  });

  it('shows handover Max speed warning chip only when handed over + paused + Max and switches to 1x on click without auto-sending', async () => {
    const runTarget = { run_id: 'r3', instance: 'i3' };
    target.set(runTarget);
    status.set({
      link: 'online',
      run: 'paused',
      run_id: 'r3',
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    paused.set(true);
    speed.set('max');
    speedControl.set({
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
    session.set(handedOverSession);

    const fixture = TestBed.createComponent(App);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    // Must not auto-send POST /api/time on mount/state change
    expect(setSpeedCalls).toEqual([]);
    expect(query(element, 'header-handover-speed-warn')).not.toBeNull();

    const switchBtn = query(element, 'header-handover-speed-1x') as HTMLButtonElement;
    expect(switchBtn).not.toBeNull();
    switchBtn.click();
    expect(setSpeedCalls).toEqual([{ value: 1, target: runTarget }]);

    // Once speed changes to 1x, warning chip hides
    speed.set(1);
    await fixture.whenStable();
    expect(query(element, 'header-handover-speed-warn')).toBeNull();

    // Back to max, but 1x disabled (min=2): warning chip hides
    speed.set('max');
    speedControl.set({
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
    speedControl.set({
      ok: true,
      reason: null,
      caution: null,
      min: 0.5,
      max: 10,
      fastest: true,
    });
    await fixture.whenStable();
    expect(query(element, 'header-handover-speed-warn')).not.toBeNull();

    paused.set(false);
    await fixture.whenStable();
    expect(query(element, 'header-handover-speed-warn')).toBeNull();

    // Ended session (result non-null) never shows warning chip
    paused.set(true);
    session.set({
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

    status.set({
      link: 'online',
      run: 'running',
      run_id: 'r1',
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    await fixture.whenStable();
    expect(pill().getAttribute('data-tone')).toBe('active');
    expect(mark().textContent).toBe('●');
    expect(pill().getAttribute('title')).toBe('実行中');
    expect(tooltip().textContent).toBe('実行中');

    status.set({
      link: 'online',
      run: 'ended',
      run_id: 'r1',
      file: 'sim.yaml',
      result: { end: 'completed', scenario: null, ok: true, message: 'passed' },
      problem: null,
    });
    await fixture.whenStable();
    expect(pill().getAttribute('data-tone')).toBe('good');
    expect(mark().textContent).toBe('✓');
    expect(pill().getAttribute('title')).toBe('成功');
    expect(tooltip().textContent).toBe('成功');
    expect(getComputedStyle(pill()).inlineSize).toBe('28px');
  });
});

describe('ControlBar FreeRun toggle and fixed Stop label', () => {
  it('toggles FreeRun override to strip scenario fields on Start, disables while running, and keeps Stop label fixed', async () => {
    const freeRunOverride = signal(false);
    const draftSpeed = signal<number | 'max' | undefined>(undefined);
    const stopInProgressReason = signal<{ code: string; message: string } | null>(null);
    const status = signal<FrontStatus>({
      link: 'online',
      run: 'none',
      run_id: null,
      file: null,
      result: null,
      problem: null,
    });
    const session = signal<SessionView | null>(null);
    const startCalls: { intent: Record<string, unknown>; file: string }[] = [];
    const launchDraft = signal<{
      file: string | null;
      intent: Record<string, unknown>;
      pageBlocked: boolean;
      onRunPage: boolean;
    }>({
      file: 'sim.yaml',
      intent: {
        variant: 'fast',
        disable: ['Logger'],
        scenario: 'scenarios/a.yaml',
        case: 'fast',
        params: { limit: 10 },
        after_scenario: 'pause',
        record_after_fail_ms: 500,
      },
      pageBlocked: false,
      onRunPage: false,
    });
    const ok = { ok: true, reason: null, caution: null };
    const no = { ok: false, reason: null, caution: null };

    await TestBed.configureTestingModule({
      imports: [ControlBar],
      providers: [
        { provide: ACTION_GUARD, useValue: 0 },
        { provide: ServerConnection, useValue: { connectionState: signal('open'), session } },
        {
          provide: SimulationTime,
          useValue: {
            target: signal(null),
            stepText: signal('100'),
            simMs: signal(null),
            speed: signal(null),
            actualSpeed: signal(null),
            paused: signal(null),
            paced: signal(false),
            behind: signal(false),
            lateness: signal(null),
            controls: () => ({
              start: ok,
              pause: no,
              resume: no,
              step: { ...no, min_ms: 1, max_ms: 60000 },
              speed: { ...no, min: 0.1, max: 10, fastest: true },
              stop: { ok: false, reason: stopInProgressReason(), caution: null },
            }),
          },
        },
        {
          provide: RunCommands,
          useValue: {
            status,
            starting: signal(false),
            stopping: signal<'stop' | 'force' | null>(null),
            controls: () => ({
              start: ok,
              pause: no,
              resume: no,
              step: { ...no, min_ms: 1, max_ms: 60000 },
              speed: { ...no, min: 0.1, max: 10, fastest: true },
              stop: { ok: false, reason: stopInProgressReason(), caution: null },
            }),
            launchDraft,
            draftSpeed,
            setDraftSpeed: (s: number | 'max' | undefined) => draftSpeed.set(s),
            freeRunOverride,
            toggleFreeRunOverride: () => freeRunOverride.update((value) => !value),
            start: (intent: Record<string, unknown>, file: string) => {
              const effective = freeRunOverride() ? withoutScenarioFields(intent) : intent;
              startCalls.push({ intent: effective as Record<string, unknown>, file });
            },
            stop: () => undefined,
          },
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(ControlBar);
    const element = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    const freeRunBtn = element.querySelector('[data-testid="header-freerun"]') as HTMLButtonElement;
    const stopBtn = element.querySelector('[data-testid="stop"]') as HTMLButtonElement;
    const startBtn = element.querySelector('[data-testid="start"]') as HTMLButtonElement;

    expect(freeRunBtn).not.toBeNull();
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('false');
    expect(freeRunBtn.disabled).toBe(false);
    expect(freeRunBtn.getAttribute('title')).toBe(
      'シナリオ選択中 — クリックでフリーランに切り替え',
    );

    // Toggle FreeRun ON -> Start sends variant/disable without scenario-only fields
    freeRunBtn.click();
    await fixture.whenStable();
    expect(freeRunOverride()).toBe(true);
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
    expect(freeRunBtn.disabled).toBe(false);
    expect(freeRunBtn.getAttribute('title')).toBe('フリーラン上書き中 — クリックでシナリオに戻す');
    startBtn.click();
    expect(startCalls[0]).toEqual({
      file: 'sim.yaml',
      intent: { variant: 'fast', disable: ['Logger'] },
    });

    // While running / stopping in FreeRun: stays lit (aria-pressed=true, opacity=0.95) and Stop label stays fixed 停止
    status.set({
      link: 'online',
      run: 'stopping',
      run_id: 'r1',
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    stopInProgressReason.set({ code: 'already-stopping', message: 'already stopping' });
    await fixture.whenStable();
    expect(freeRunBtn.disabled).toBe(true);
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
    expect(Number(getComputedStyle(freeRunBtn).opacity)).toBeGreaterThanOrEqual(0.95);
    expect(stopBtn.textContent).toContain('停止');
    expect(stopBtn.textContent).not.toContain('止めています');
    expect(stopBtn.getAttribute('title')).toBe('停止を要求しました。');

    // Active run with scenario reflects scenario mode (aria-pressed=false)
    session.set({
      id: 'run-scn',
      state: 'running',
      launcher: { running: true },
      result: null,
      scenario: { file: 'scenarios/a.yaml' },
      intent: { scenario: 'scenarios/a.yaml' },
    } as unknown as SessionView);
    await fixture.whenStable();
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('false');
    expect(freeRunBtn.disabled).toBe(true);
    session.set(null);

    // Toggle FreeRun OFF once idle again -> scenario intent is sent intact
    stopInProgressReason.set(null);
    status.set({
      link: 'online',
      run: 'none',
      run_id: null,
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    await fixture.whenStable();
    expect(freeRunBtn.disabled).toBe(false);
    freeRunBtn.click();
    await fixture.whenStable();
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('false');
    startBtn.click();
    expect(startCalls[1]).toEqual({
      file: 'sim.yaml',
      intent: {
        variant: 'fast',
        disable: ['Logger'],
        scenario: 'scenarios/a.yaml',
        case: 'fast',
        params: { limit: 10 },
        after_scenario: 'pause',
        record_after_fail_ms: 500,
      },
    });

    // When no scenario is selected at all -> effectiveFreeRun=true, disabled=true, and stays glowing (opacity=0.95)
    launchDraft.set({
      file: 'sim.yaml',
      intent: { variant: 'fast', disable: ['Logger'] },
      pageBlocked: false,
      onRunPage: false,
    });
    await fixture.whenStable();
    expect(freeRunBtn.getAttribute('aria-pressed')).toBe('true');
    expect(freeRunBtn.disabled).toBe(true);
    expect(Number(getComputedStyle(freeRunBtn).opacity)).toBeGreaterThanOrEqual(0.95);
    expect(freeRunBtn.getAttribute('title')).toBe('フリーラン（シナリオ未選択）');
  });
});

describe('ControlBar idle launch-intent overrides with real RunCommands off /run', () => {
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
    http.expectOne('api/app').flush(httpEx.get('app')?.response as object);

    // Bring Front online so idle controls are enabled
    fake.last().open();
    fake.last().send((wsEx.get('ws-pass') ?? [])[0]);
    fake.last().send((wsEx.get('ws-pass') ?? [])[1]);
    await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 5));
    TestBed.tick();

    const speedBtn = (id: string) =>
      element.querySelector(`[data-testid="header-speed-${id}"]`) as HTMLButtonElement;
    const startBtn = () => element.querySelector('[data-testid="start"]') as HTMLButtonElement;
    const freeRunBtn = () =>
      element.querySelector('[data-testid="header-freerun"]') as HTMLButtonElement;

    return { httpEx, wsEx, fake, http, runCommands, speedBtn, startBtn, freeRunBtn };
  }

  it('applies Tier 2 idle draftSpeed off /run when launchDraft.intent.speed is populated', async () => {
    const { httpEx, http, runCommands, speedBtn, startBtn } = await mountControlBar();

    // Off /run after visiting /run — launchDraft.intent.speed is already populated (1)
    runCommands.setLaunchDraft({
      file: 'sim.yaml',
      intent: {
        variant: 'fast',
        speed: 1,
        scenario: 'scenarios/a.yaml',
        case: 'c1',
      },
      pageBlocked: false,
      onRunPage: false,
    });
    TestBed.tick();
    expect(speedBtn('1').getAttribute('aria-pressed')).toBe('true');

    speedBtn('2').click();
    TestBed.tick();
    expect(runCommands.draftSpeed()).toBe(2);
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
    });
    expect(runCommands.draftSpeed()).toBeUndefined();
    firstRun.flush(httpEx.get('run')?.response as object);
  });

  it('applies both FreeRun override and Tier 2 idle draftSpeed off /run', async () => {
    const { httpEx, http, runCommands, speedBtn, startBtn, freeRunBtn } = await mountControlBar();

    runCommands.setLaunchDraft({
      file: 'sim.yaml',
      intent: {
        variant: 'fast',
        speed: 1,
        scenario: 'scenarios/a.yaml',
        case: 'c1',
      },
      pageBlocked: false,
      onRunPage: false,
    });
    TestBed.tick();

    freeRunBtn().click();
    speedBtn('max').click();
    TestBed.tick();
    expect(speedBtn('max').getAttribute('aria-pressed')).toBe('true');

    startBtn().click();
    const secondRun = http.expectOne('api/run');
    expect(secondRun.request.body).toEqual({
      file: 'sim.yaml',
      disable: [],
      variant: 'fast',
      speed: 'max',
    });
    expect(runCommands.draftSpeed()).toBeUndefined();
    secondRun.flush(httpEx.get('run')?.response as object);
  });

  it('applies Tier 2 idle draftSpeed off /run when starting from ended session.intent without launchDraft', async () => {
    const { httpEx, wsEx, fake, http, runCommands, speedBtn, startBtn } = await mountControlBar();

    const baseSession = ((wsEx.get('ws-pass') ?? [])[3] as { session: Record<string, unknown> })
      .session;
    fake.last().send({
      type: 'session',
      stream_seq: 10,
      session: {
        ...baseSession,
        id: 'ended-1',
        file: 'sim.yaml',
        speed: 1,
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
        intent: { variant: 'small', speed: 1 },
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
    await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 5));
    TestBed.tick();
    expect(speedBtn('1').getAttribute('aria-pressed')).toBe('true');

    speedBtn('5').click();
    TestBed.tick();
    expect(speedBtn('5').getAttribute('aria-pressed')).toBe('true');

    startBtn().click();
    const thirdRun = http.expectOne('api/run');
    expect(thirdRun.request.body).toEqual({
      file: 'sim.yaml',
      disable: [],
      variant: 'small',
      speed: 5,
    });
    expect(runCommands.draftSpeed()).toBeUndefined();
    thirdRun.flush(httpEx.get('run')?.response as object);
  });
});

describe('ControlBar operational resilience, force stop, real-time lock, monitor disconnect, and staging', () => {
  it('renders global crash alert strip with inline stderr tail toggle, dismisses, and reappears on new session', async () => {
    const session = signal<SessionView | null>(null);
    const status = signal<FrontStatus>({
      link: 'online',
      run: 'ended',
      run_id: 'r1',
      file: 'sim.yaml',
      result: { end: 'failed', scenario: null, ok: false, message: 'failed' },
      problem: null,
    });
    const ok = { ok: true, reason: null, caution: null };
    const no = { ok: false, reason: null, caution: null };

    await TestBed.configureTestingModule({
      imports: [ControlBar],
      providers: [
        { provide: ACTION_GUARD, useValue: 0 },
        { provide: ServerConnection, useValue: { connectionState: signal('open'), session } },
        {
          provide: SimulationTime,
          useValue: {
            target: signal(null),
            stepText: signal('100'),
            simMs: signal(null),
            speed: signal(null),
            actualSpeed: signal(null),
            paused: signal(null),
            paced: signal(false),
            behind: signal(false),
            lateness: signal(null),
            controls: () => ({
              start: ok,
              stop: no,
              force_stop: no,
              pause: no,
              resume: no,
              step: { ...no, min_ms: 1, max_ms: 60000 },
              run_until: no,
              speed: { ...no, min: 0.1, max: 10, fastest: true },
            }),
          },
        },
        {
          provide: RunCommands,
          useValue: {
            status,
            starting: signal(false),
            controls: () => ({ start: ok, stop: no, force_stop: no }),
            launchDraft: signal(null),
            stagedParameters: signal(new Map()),
            start: vi.fn(),
            stop: vi.fn(),
            forceStop: vi.fn(),
          },
        },
      ],
    }).compileComponents();

    session.set({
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

    const fixture = TestBed.createComponent(ControlBar);
    const el = fixture.nativeElement as HTMLElement;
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

    status.set({
      ...status(),
      run_id: 'r2',
    });
    session.set({
      ...(session() as unknown as Record<string, unknown>),
      id: 'r2',
    } as unknown as SessionView);
    await fixture.whenStable();
    expect(strip()).not.toBeNull();
  });

  it('exposes direct Force stop for active manual participants, 1x real-time lock badge, disconnect & start, and staged parameter pill', async () => {
    const runTarget = { run_id: 'r9', instance: 'inst-9' };
    const session = signal<SessionView | null>(null);
    const status = signal<FrontStatus>({
      link: 'online',
      run: 'none',
      run_id: null,
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    const startCtrl = signal<{
      ok: boolean;
      reason: { code: string; message: string } | null;
      caution: null;
    }>({
      ok: false,
      reason: {
        code: 'already-running',
        message: 'an external CAN monitor is active: disconnect it before starting a simulation',
      },
      caution: null,
    });
    const forceCtrl = signal<{
      ok: boolean;
      reason: { code: string; message: string } | null;
      caution: null;
    }>({ ok: false, reason: { code: 'not-running', message: 'not running' }, caution: null });
    const speedCtrl = signal({
      ok: false,
      reason: { code: 'not-running', message: 'not running' } as {
        code: string;
        message: string;
      } | null,
      caution: null,
      min: 0.1,
      max: 10,
      fastest: true,
    });
    const staged = signal<ReadonlyMap<string, number | boolean | string>>(
      new Map([['Engine.engine.mode', 1]]),
    );
    const disconnectCalls: { intent: Record<string, unknown>; file: string }[] = [];
    const forceStopCalls: (RunTarget | undefined)[] = [];
    const clearStagedCalls: number[] = [];
    const no = { ok: false, reason: null, caution: null };

    await TestBed.configureTestingModule({
      imports: [ControlBar],
      providers: [
        { provide: ACTION_GUARD, useValue: 0 },
        {
          provide: ServerConnection,
          useValue: {
            connectionState: signal('open'),
            session,
            currentTarget: () => runTarget,
          },
        },
        {
          provide: SimulationTime,
          useValue: {
            target: signal(runTarget),
            stepText: signal('100'),
            simMs: signal(null),
            speed: signal(1),
            actualSpeed: signal(null),
            paused: signal(false),
            paced: signal(false),
            behind: signal(false),
            lateness: signal(null),
            controls: () => ({
              start: startCtrl(),
              stop: no,
              force_stop: forceCtrl(),
              pause: no,
              resume: no,
              step: { ...no, min_ms: 1, max_ms: 60000 },
              run_until: no,
              speed: speedCtrl(),
            }),
          },
        },
        {
          provide: RunCommands,
          useValue: {
            status,
            starting: signal(false),
            controls: () => ({ start: startCtrl(), stop: no, force_stop: forceCtrl() }),
            launchDraft: signal({
              file: 'connect.yaml',
              intent: { connect: { ETH_EXT: 'fake0' } },
              pageBlocked: false,
              timeLock: { locked: true, because: ['ETH_EXT'] },
            }),
            stagedParameters: staged,
            clearStagedParameters: () => {
              clearStagedCalls.push(1);
              staged.set(new Map());
            },
            disconnectingAndStarting: signal(false),
            disconnectStartError: signal(null),
            disconnectMonitorAndStart: (intent: Record<string, unknown>, file: string) => {
              disconnectCalls.push({ intent, file });
              return Promise.resolve();
            },
            start: vi.fn(),
            stop: vi.fn(),
            forceStop: (t?: RunTarget) => forceStopCalls.push(t),
          },
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(ControlBar);
    const el = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    // 1. Explicit 1x real-time lock badge visible from pre-run timeLock
    const lockBadge = el.querySelector('[data-testid="header-realtime-lock"]');
    expect(lockBadge?.textContent).toContain('1x 実時間固定');
    expect(lockBadge?.textContent).toContain('ETH_EXT');

    // 2. 1-click Disconnect external monitor & Start action visible and dispatches cleanly
    const disconnectBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="disconnect-monitor-and-start"]',
    )!;
    expect(disconnectBtn).not.toBeNull();
    expect(disconnectBtn.textContent).toContain('外部モニターを切断して開始');
    disconnectBtn.click();
    expect(disconnectCalls).toEqual([
      { intent: { connect: { ETH_EXT: 'fake0' } }, file: 'connect.yaml' },
    ]);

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
    expect(clearStagedCalls).toHaveLength(1);
    expect(el.querySelector('[data-testid="header-staged-params"]')).toBeNull();

    // 4. Direct Force stop exposed when manual participant remains active
    status.set({
      link: 'online',
      run: 'waiting',
      run_id: 'r9',
      file: 'manual.yaml',
      result: null,
      problem: null,
    });
    forceCtrl.set({
      ok: false,
      reason: { code: 'not-stopping', message: 'ask for stop first' },
      caution: null,
    });
    session.set({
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
    staged.set(new Map([['Engine.engine.mode', 2]]));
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
    expect(forceStopCalls).toEqual([runTarget]);
  });

  it('surfaces action failure and disconnect-monitor error off /run and deduplicates both on /run', async () => {
    const session = signal<SessionView | null>(null);
    const status = signal<FrontStatus>({
      link: 'online',
      run: 'none',
      run_id: null,
      file: 'forever.yaml',
      result: null,
      problem: null,
    });
    const draft = signal({
      file: 'forever.yaml',
      intent: { scenario: 'scenarios/throttle.yaml' },
      pageBlocked: false,
      onRunPage: false,
    });
    const staged = signal<ReadonlyMap<string, number | boolean | string>>(
      new Map([['Engine.engine.mode', 1]]),
    );
    const failure = signal<{
      op: 'start';
      problem: { code: string; message: string };
      localized?: boolean;
    } | null>({
      op: 'start',
      problem: {
        code: 'staged-parameters-with-scenario',
        message: 'シナリオ実行では Step-0 予約済みパラメーターを併用できません。',
      },
      localized: true,
    });
    const disconnectStartError = signal<string | null>('monitor disconnect timed out');
    const clearStagedCalls: number[] = [];
    const ok = { ok: true, reason: null, caution: null };
    const no = { ok: false, reason: null, caution: null };

    await TestBed.configureTestingModule({
      imports: [ControlBar],
      providers: [
        { provide: ACTION_GUARD, useValue: 0 },
        { provide: ServerConnection, useValue: { connectionState: signal('open'), session } },
        {
          provide: SimulationTime,
          useValue: {
            target: signal(null),
            stepText: signal('100'),
            simMs: signal(null),
            speed: signal(null),
            actualSpeed: signal(null),
            paused: signal(null),
            paced: signal(false),
            behind: signal(false),
            lateness: signal(null),
            controls: () => ({
              start: ok,
              stop: no,
              force_stop: no,
              pause: no,
              resume: no,
              step: { ...no, min_ms: 1, max_ms: 60000 },
              run_until: no,
              speed: { ...no, min: 0.1, max: 10, fastest: true },
            }),
          },
        },
        {
          provide: RunCommands,
          useValue: {
            status,
            starting: signal(false),
            controls: () => ({ start: ok, stop: no, force_stop: no }),
            launchDraft: draft,
            stagedParameters: staged,
            clearStagedParameters: () => {
              clearStagedCalls.push(1);
              staged.set(new Map());
              failure.set(null);
            },
            failure,
            clearLocalStartError: () => failure.set(null),
            disconnectingAndStarting: signal(false),
            disconnectStartError,
            disconnectStartErrorEnglish: signal(false),
            clearDisconnectStartError: () => disconnectStartError.set(null),
            start: vi.fn(),
            stop: vi.fn(),
            forceStop: vi.fn(),
          },
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(ControlBar);
    const el = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();

    // Off /run: both banners render in app-control-bar, with 1-click clear-staged button
    expect(el.querySelector('[data-testid="disconnect-monitor-error"]')?.textContent).toContain(
      'monitor disconnect timed out',
    );
    const actionErr = el.querySelector('[data-testid="header-action-error"]');
    expect(actionErr?.textContent).toContain('併用できません');
    expect(el.querySelector('[data-testid="header-action-error-clear-staged"]')).not.toBeNull();

    // On /run: both banners are suppressed in app-control-bar to avoid duplicating run-page banners
    draft.set({ ...draft(), onRunPage: true });
    await fixture.whenStable();
    expect(el.querySelector('[data-testid="disconnect-monitor-error"]')).toBeNull();
    expect(el.querySelector('[data-testid="header-action-error"]')).toBeNull();

    // Returning off /run restores the banner; 1-click clear staged removes both staged params and refusal
    draft.set({ ...draft(), onRunPage: false });
    await fixture.whenStable();
    (
      el.querySelector('[data-testid="header-action-error-clear-staged"]') as HTMLButtonElement
    ).click();
    await fixture.whenStable();
    expect(clearStagedCalls).toHaveLength(1);
    expect(el.querySelector('[data-testid="header-action-error"]')).toBeNull();
  });

  it('arms Force stop immediately without an 800 ms guard delay', async () => {
    const runTarget = { run_id: 'r10', instance: 'inst-10' };
    const ok = { ok: true, reason: null, caution: null };
    const no = { ok: false, reason: null, caution: null };
    await TestBed.configureTestingModule({
      imports: [ControlBar],
      providers: [
        { provide: ACTION_GUARD, useValue: 800 },
        {
          provide: ServerConnection,
          useValue: {
            connectionState: signal('open'),
            session: signal({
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
            } as unknown as SessionView),
            currentTarget: () => runTarget,
          },
        },
        {
          provide: SimulationTime,
          useValue: {
            target: signal(runTarget),
            stepText: signal('100'),
            simMs: signal(null),
            speed: signal(1),
            actualSpeed: signal(null),
            paused: signal(false),
            paced: signal(false),
            behind: signal(false),
            lateness: signal(null),
            controls: () => ({
              start: no,
              stop: no,
              force_stop: ok,
              pause: no,
              resume: no,
              step: { ...no, min_ms: 1, max_ms: 60000 },
              run_until: no,
              speed: { ...no, min: 0.1, max: 10, fastest: true },
            }),
          },
        },
        {
          provide: RunCommands,
          useValue: {
            status: signal<FrontStatus>({
              link: 'online',
              run: 'stopping',
              run_id: 'r10',
              file: 'sim.yaml',
              result: null,
              problem: null,
            }),
            starting: signal(false),
            controls: () => ({ start: no, stop: no, force_stop: ok }),
            start: vi.fn(),
            stop: vi.fn(),
            forceStop: vi.fn(),
          },
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(ControlBar);
    await fixture.whenStable();
    const forceBtn = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      '[data-testid="force-stop"]',
    );
    expect(forceBtn).not.toBeNull();
    expect(forceBtn!.getAttribute('data-armed')).toBe('true');
    expect(forceBtn!.getAttribute('aria-disabled')).toBeNull();
  });
});
