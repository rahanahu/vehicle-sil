import { TestBed } from '@angular/core/testing';
import { ActionError, CheckResult, Front, Readable, VariableScalar } from '@vehicle-sil/gui-client';
import { GUI_FRONT } from './gui-client';
import { RunCommands, extractTimeLock } from './run-commands';

class Cell<T> implements Readable<T> {
  private readonly listeners = new Set<(v: T) => void>();
  constructor(private value: T) {}
  get = (): T => this.value;
  subscribe = (listener: (v: T) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  set(next: T): void {
    this.value = next;
    for (const listener of [...this.listeners]) listener(next);
  }
}

describe('RunCommands', () => {
  const staged = new Cell<ReadonlyMap<string, VariableScalar>>(new Map());
  const starting = new Cell(false);
  const currentStopping = new Cell<'stop' | 'force' | null>(null);
  const controls = new Cell({
    start: {
      ok: true,
      reason: null as { code: string; message: string } | null,
      caution: null,
    },
    stop: { ok: false, reason: null, caution: null },
    force_stop: { ok: false, reason: null, caution: null },
    pause: { ok: false, reason: null, caution: null },
    resume: { ok: false, reason: null, caution: null },
    step: { ok: false, reason: null, caution: null, min_ms: 1, max_ms: 1000 },
    run_until: { ok: false, reason: null, caution: null },
    speed: { ok: false, reason: null, caution: null, min: 0.1, max: 10, fastest: true },
    save: { ok: true, reason: null, caution: null },
  });
  const status = new Cell({
    link: 'online' as const,
    run: 'none' as const,
    run_id: null,
    file: 'sim.yaml',
    result: null,
    problem: null,
  });

  let stopMonitorSpy: ReturnType<typeof vi.fn>;
  let startSpy: ReturnType<typeof vi.fn>;
  let stageSpy: ReturnType<typeof vi.fn>;
  let clearStagedSpy: ReturnType<typeof vi.fn>;
  let commands: RunCommands;

  beforeEach(() => {
    staged.set(new Map());
    starting.set(false);
    currentStopping.set(null);
    controls.set({
      ...controls.get(),
      start: { ok: true, reason: null, caution: null },
    });
    stopMonitorSpy = vi.fn(async () => ({ monitor: null, can: null }));
    startSpy = vi.fn(async () => undefined);
    stageSpy = vi.fn((writes: Record<string, VariableScalar>) => {
      const next = new Map(staged.get());
      for (const [k, v] of Object.entries(writes)) next.set(k, v);
      staged.set(next);
    });
    clearStagedSpy = vi.fn((keys?: readonly string[]) => {
      if (!keys) {
        staged.set(new Map());
        return;
      }
      const next = new Map(staged.get());
      for (const k of keys) next.delete(k);
      staged.set(next);
    });

    const fakeFront = {
      controls,
      status,
      stagedParameters: staged,
      low: { run: { starting, currentStopping } },
      run: {
        start: startSpy,
        stop: vi.fn(async () => undefined),
        forceStop: vi.fn(async () => undefined),
      },
      check: vi.fn(async () => ({
        result: 'passed',
        participants: [],
        networks: [],
        findings: [],
      })),
      stopCanMonitor: stopMonitorSpy,
      stageParameters: stageSpy,
      clearStagedParameters: clearStagedSpy,
    };

    TestBed.configureTestingModule({
      providers: [{ provide: GUI_FRONT, useValue: fakeFront as unknown as Front }],
    });
    commands = TestBed.inject(RunCommands);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('chains stopCanMonitor -> start cleanly and prevents double-starting while in-flight', async () => {
    let resolveStop!: () => void;
    stopMonitorSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStop = () => resolve({ monitor: null, can: null });
        }),
    );

    const first = commands.disconnectMonitorAndStart({ speed: 2 }, 'sim.yaml');
    const second = commands.disconnectMonitorAndStart({ speed: 2 }, 'sim.yaml');
    expect(commands.disconnectingAndStarting()).toBe(true);
    expect(stopMonitorSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).not.toHaveBeenCalled();

    resolveStop();
    await Promise.all([first, second]);

    expect(commands.disconnectingAndStarting()).toBe(false);
    expect(commands.disconnectStartError()).toBeNull();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith({ speed: 2 }, { file: 'sim.yaml' });
  });

  it('waits for controls.start monitor block to clear after stopCanMonitor before starting', async () => {
    controls.set({
      ...controls.get(),
      start: {
        ok: false,
        reason: {
          code: 'already-running',
          message: 'an external CAN monitor is active: disconnect it before starting a simulation',
        },
        caution: null,
      },
    });
    const pending = commands.disconnectMonitorAndStart({}, 'sim.yaml');
    await Promise.resolve();
    await Promise.resolve();
    expect(stopMonitorSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).not.toHaveBeenCalled();

    controls.set({
      ...controls.get(),
      start: { ok: true, reason: null, caution: null },
    });
    await pending;

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(commands.disconnectingAndStarting()).toBe(false);
  });

  it('surfaces stopCanMonitor error and does not call start when disconnect fails', async () => {
    stopMonitorSpy.mockRejectedValue(new Error('monitor stop refused'));
    await commands.disconnectMonitorAndStart({}, 'sim.yaml');

    expect(commands.disconnectingAndStarting()).toBe(false);
    expect(commands.disconnectStartError()).toContain('monitor stop refused');
    expect(commands.disconnectStartErrorEnglish()).toBe(true);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('aborts without calling start and surfaces a localized error when can-monitor-active never clears within timeout', async () => {
    vi.useFakeTimers();
    try {
      controls.set({
        ...controls.get(),
        start: {
          ok: false,
          reason: {
            code: 'can-monitor-active',
            message: 'an external CAN monitor is active',
          },
          caution: null,
        },
      });

      const pending = commands.disconnectMonitorAndStart({}, 'sim.yaml');
      await vi.advanceTimersByTimeAsync(2000);
      await pending;

      expect(stopMonitorSpy).toHaveBeenCalledTimes(1);
      expect(startSpy).not.toHaveBeenCalled();
      expect(commands.disconnectingAndStarting()).toBe(false);
      expect(commands.disconnectStartError()).toBeTruthy();
      expect(commands.disconnectStartErrorEnglish()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts without calling start when monitor clears into a different start block', async () => {
    controls.set({
      ...controls.get(),
      start: {
        ok: false,
        reason: {
          code: 'can-monitor-active',
          message: 'an external CAN monitor is active',
        },
        caution: null,
      },
    });

    const pending = commands.disconnectMonitorAndStart({}, 'sim.yaml');
    await Promise.resolve();
    await Promise.resolve();
    controls.set({
      ...controls.get(),
      start: {
        ok: false,
        reason: { code: 'offline', message: 'server connection lost' },
        caution: null,
      },
    });
    await pending;

    expect(startSpy).not.toHaveBeenCalled();
    expect(commands.disconnectStartError()).toContain('server connection lost');
    expect(commands.disconnectStartErrorEnglish()).toBe(true);
  });

  it('refuses locally without sending POST /api/run when scenario and staged Step-0 parameters are combined', () => {
    commands.stageParameters({ 'Engine.engine.mode': 1 });
    commands.start({ scenario: 'scenarios/throttle.yaml' }, 'forever.yaml');

    expect(startSpy).not.toHaveBeenCalled();
    expect(commands.failure()).toMatchObject({
      op: 'start',
      localized: true,
      problem: { code: 'staged-parameters-with-scenario' },
    });

    // Clearing staged parameters automatically clears the refusal and allows scenario start
    commands.clearStagedParameters();
    expect(commands.failure()).toBeNull();
    commands.start({ scenario: 'scenarios/throttle.yaml' }, 'forever.yaml');
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(
      { scenario: 'scenarios/throttle.yaml' },
      { file: 'forever.yaml' },
    );
  });

  it('allows staged Step-0 parameters when FreeRun override strips scenario fields', () => {
    commands.stageParameters({ 'Engine.engine.mode': 1 });
    commands.setFreeRunOverride(true);
    commands.start({ scenario: 'scenarios/throttle.yaml', speed: 2 }, 'forever.yaml');

    expect(commands.failure()).toBeNull();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith({ speed: 2 }, { file: 'forever.yaml' });
  });

  it('wires stageParameters, clearStagedParameters, and stagedParameters signals', () => {
    expect(commands.stagedParameterCount()).toBe(0);
    commands.stageParameters({ 'Engine.engine.mode': 1 });
    expect(stageSpy).toHaveBeenCalledWith({ 'Engine.engine.mode': 1 });
    expect(commands.stagedParameterCount()).toBe(1);
    expect(commands.stagedParameterEntries()).toEqual([['Engine.engine.mode', 1]]);

    commands.clearStagedParameters();
    expect(clearStagedSpy).toHaveBeenCalledTimes(1);
    expect(commands.stagedParameterCount()).toBe(0);
  });

  it('extracts time_lock metadata safely from CheckResult.raw', () => {
    expect(extractTimeLock(null)).toBeNull();
    const locked = {
      raw: { time_lock: { locked: true, because: ['ETH_EXT', 'CanBridge'] } },
    } as unknown as CheckResult;
    expect(extractTimeLock(locked)).toEqual({ locked: true, because: ['ETH_EXT', 'CanBridge'] });
  });

  it('increments selfRunStartedSeq strictly after front.run.start resolves and never on refusal, 409 rejection, or starting()', async () => {
    expect(commands.selfRunStartedSeq()).toBe(0);

    // 1. Pre-validation refusal (staged params + scenario) must not increment
    commands.stageParameters({ 'Engine.engine.mode': 1 });
    commands.start({ scenario: 'scenarios/throttle.yaml' }, 'forever.yaml');
    await Promise.resolve();
    expect(commands.selfRunStartedSeq()).toBe(0);
    commands.clearStagedParameters();

    // 2. While starting() is true and POST /api/run is still pending, must not increment
    let resolveStart!: () => void;
    let rejectStart!: (err: unknown) => void;
    startSpy.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          resolveStart = resolve;
          rejectStart = reject;
        }),
    );
    starting.set(true);
    commands.start({ speed: 1 }, 'sim.yaml');
    await Promise.resolve();
    expect(commands.selfRunStartedSeq()).toBe(0);

    // 3. HTTP 409 / ActionError rejection must not increment
    rejectStart(new ActionError('already-running', 'a run is already running', 'refused'));
    await Promise.resolve();
    await Promise.resolve();
    starting.set(false);
    expect(commands.selfRunStartedSeq()).toBe(0);

    // 4. Normal resolution increments selfRunStartedSeq exactly once
    startSpy.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    );
    starting.set(true);
    commands.start({ speed: 1 }, 'sim.yaml');
    await Promise.resolve();
    expect(commands.selfRunStartedSeq()).toBe(0);

    resolveStart();
    await Promise.resolve();
    await Promise.resolve();
    starting.set(false);
    expect(commands.selfRunStartedSeq()).toBe(1);
  });
});
