import { TestBed } from '@angular/core/testing';
import {
  ActionError,
  type CheckResult,
  type ConfigList,
  type Front,
  type Readable,
} from '@vehicle-sil/gui-client';
import { createFrontWithTransport, getLowClient } from '@vehicle-sil/gui-client/low';
import type { ScenarioList } from '@vehicle-sil/gui-client/protocol';
import { FakeHttp, FakeWebSockets } from '@vehicle-sil/gui-client/testing';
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

const PASSING_CHECK: CheckResult = {
  result: 'passed',
  file: 'sim.yaml',
  errors: 0,
  warnings: 0,
  notes: 0,
  findings: [],
  networks: [],
  variants: [],
  variant: null,
  scenario: null,
  participants: [],
} as unknown as CheckResult;

describe('RunCommands', () => {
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
    speed: {
      ok: false,
      reason: null as { code: string; message: string } | null,
      caution: null as { code: string; message: string } | null,
      min: 0.1,
      max: 10,
      fastest: true,
    },
    save: { ok: true, reason: null, caution: null },
  });
  const status = new Cell({
    link: 'online' as 'online' | 'offline' | 'connecting',
    run: 'none' as
      'none' | 'starting' | 'waiting' | 'running' | 'paused' | 'stopping' | 'ended' | 'crashed',
    run_id: null as string | null,
    target: null,
    file: 'sim.yaml' as string | null,
    result: null,
    problem: null as { code: string; message: string } | null,
  });
  const clock = new Cell({
    sim_ms: null as number | null,
    speed: null as number | 'max' | null,
    actual_speed: null as number | null,
  });
  const appCell = new Cell({ initial_file: 'sim.yaml' as string | null });
  const limitsCell = new Cell({ speed_min: 0.1, speed_max: 10, speed_default: 1 });
  const sessionCell = new Cell<unknown>(null);

  let stopMonitorSpy: ReturnType<typeof vi.fn>;
  let startSpy: ReturnType<typeof vi.fn>;
  let forceStopSpy: ReturnType<typeof vi.fn>;
  let setSpeedSpy: ReturnType<typeof vi.fn>;
  let configsSpy: ReturnType<typeof vi.fn>;
  let scenariosSpy: ReturnType<typeof vi.fn>;
  let checkSpy: ReturnType<typeof vi.fn>;
  let testFront: Front | null = null;
  let commands: RunCommands;

  beforeEach(async () => {
    starting.set(false);
    currentStopping.set(null);
    status.set({
      link: 'online',
      run: 'none',
      run_id: null,
      target: null,
      file: 'sim.yaml',
      result: null,
      problem: null,
    });
    clock.set({ sim_ms: null, speed: null, actual_speed: null });
    appCell.set({ initial_file: 'sim.yaml' });
    limitsCell.set({ speed_min: 0.1, speed_max: 10, speed_default: 1 });
    sessionCell.set(null);
    controls.set({
      ...controls.get(),
      start: { ok: true, reason: null, caution: null },
      speed: { ok: false, reason: null, caution: null, min: 0.1, max: 10, fastest: true },
    });

    stopMonitorSpy = vi.fn(async () => ({ monitor: null, can: null }));
    startSpy = vi.fn(async () => ({}));
    forceStopSpy = vi.fn(async () => undefined);
    setSpeedSpy = vi.fn(async () => undefined);
    configsSpy = vi.fn(async (): Promise<ConfigList> => ({
      files: [
        { path: 'sim.yaml', simulation: true },
        { path: 'forever.yaml', simulation: true },
      ],
      truncated: false,
    }));
    scenariosSpy = vi.fn(async (): Promise<ScenarioList> => ({
      file: 'sim.yaml',
      directory: 'scenarios',
      found: true,
      scenarios: [{ name: 'throttle', path: 'scenarios/throttle.yaml', title: null }],
      truncated: false,
    }));
    checkSpy = vi.fn(async () => PASSING_CHECK);

    const front = createFrontWithTransport({
      autoConnect: false,
      http: new FakeHttp().transport,
      socket: new FakeWebSockets().factory,
    });
    testFront = front;
    const low = getLowClient(front);
    Object.assign(low, {
      run: { starting, currentStopping },
      session: {
        session: sessionCell,
        currentInstance: () => 'inst-1',
        runSwitchSeq: () => 0,
        ready: { get: () => false },
        currentTarget: () =>
          status.get().run_id ? { instance: 'inst-1', run_id: status.get().run_id } : null,
      },
      connection: { epoch: { get: () => 0 } },
      app: appCell,
      limits: limitsCell,
      scenarios: scenariosSpy,
    });
    Object.assign(front, {
      controls,
      status,
      clock,
      configs: configsSpy,
      run: {
        ...front.run,
        start: startSpy,
        stop: vi.fn(async () => undefined),
        forceStop: forceStopSpy,
      },
      time: {
        ...front.time,
        setSpeed: setSpeedSpy,
      },
      check: checkSpy,
      canMonitor: {
        ...front.canMonitor,
        stop: stopMonitorSpy,
      },
    });

    TestBed.configureTestingModule({
      providers: [{ provide: GUI_FRONT, useValue: front }],
    });
    commands = TestBed.inject(RunCommands);
    // Let initial configs + scenarios promises settle
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await commands.draft.check();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    testFront?.close();
    testFront = null;
  });

  it('chains stopCanMonitor -> start cleanly through LaunchDraft and prevents double-starting while in-flight', async () => {
    let resolveStop!: () => void;
    stopMonitorSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStop = () => resolve({ monitor: null, can: null });
        }),
    );
    await commands.setSpeed(2);
    await commands.draft.check();

    const first = commands.disconnectMonitorAndStart();
    const second = commands.disconnectMonitorAndStart();
    expect(commands.disconnectingAndStarting()).toBe(true);
    expect(stopMonitorSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).not.toHaveBeenCalled();

    resolveStop();
    await Promise.all([first, second]);

    expect(commands.disconnectingAndStarting()).toBe(false);
    expect(commands.disconnectStartError()).toBeNull();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith({ speed: 2 }, { file: 'sim.yaml' });
    // Preferred speed is preserved after start (D7)
    expect(commands.speedView().preferred).toBe(2);
  });

  it('aborts disconnectMonitorAndStart with 0 POST /api/run if the draft mutates while awaiting stopCanMonitor', async () => {
    let resolveStop!: () => void;
    stopMonitorSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStop = () => resolve({ monitor: null, can: null });
        }),
    );
    const pending = commands.disconnectMonitorAndStart();
    expect(commands.disconnectingAndStarting()).toBe(true);

    // Mutate the draft mid-await (D7)
    commands.draft.setFile('forever.yaml');
    resolveStop();
    const ok = await pending;

    expect(ok).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();
    expect(commands.disconnectingAndStarting()).toBe(false);
    expect(commands.disconnectStartError()).toContain('変更された');
    expect(commands.disconnectStartErrorEnglish()).toBe(false);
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
    const pending = commands.disconnectMonitorAndStart();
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
    await commands.disconnectMonitorAndStart();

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

      const pending = commands.disconnectMonitorAndStart();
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

    const pending = commands.disconnectMonitorAndStart();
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

  it('refuses locally without sending POST /api/run when scenario and staged Step-0 parameters are combined', async () => {
    commands.draft.setFile('forever.yaml');
    await Promise.resolve();
    await Promise.resolve();
    commands.draft.update({ scenario: 'scenarios/throttle.yaml' });
    await commands.draft.check();
    commands.draft.stageParameters({ 'Engine.engine.mode': 1 });

    const ok = await commands.startDraft();
    expect(ok).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();
    expect(commands.failure()).toMatchObject({
      op: 'start',
      localized: true,
      problem: { code: 'staged-parameters-with-scenario' },
    });

    // Clearing staged parameters automatically clears the refusal and allows scenario start
    commands.clearStagedParameters();
    expect(commands.failure()).toBeNull();
    const ok2 = await commands.startDraft();
    expect(ok2).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(
      { scenario: 'scenarios/throttle.yaml' },
      { file: 'forever.yaml' },
    );
  });

  it('allows staged Step-0 parameters and start_paused when FreeRun is enabled and preserves scenario', async () => {
    commands.draft.setFile('forever.yaml');
    await Promise.resolve();
    await Promise.resolve();
    commands.draft.update({ scenario: 'scenarios/throttle.yaml', start_paused: true });
    commands.draft.stageParameters({ 'Engine.engine.mode': 1 });
    await commands.setSpeed(2);
    commands.draft.setFreeRun(true);
    await commands.draft.check();

    const ok = await commands.startDraft();
    expect(ok).toBe(true);
    expect(commands.failure()).toBeNull();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(
      { speed: 2, start_paused: true },
      { file: 'forever.yaml', parameters: [{ peer: 'Engine', name: 'engine.mode', value: 1 }] },
    );
    // Preserved scenario remains intact in draft after FreeRun start (D6 bug b)
    expect(commands.draftSnapshot().selection.scenario).toBe('scenarios/throttle.yaml');
  });

  it('refuses start with 0 POST /api/run in all selector non-confirmed states (cleared, out-of-list, truncated-unconfirmed, error, empty)', async () => {
    // Cleared
    commands.draft.clearFile();
    expect(await commands.startDraft({ requirePassingCheck: false })).toBe(false);
    expect(commands.draftSnapshot().fileStatus).toBe('cleared');
    expect(startSpy).not.toHaveBeenCalled();

    // Out of list
    commands.draft.setFile('missing.yaml');
    expect(await commands.startDraft({ requirePassingCheck: false })).toBe(false);
    expect(commands.draftSnapshot().fileStatus).toBe('out-of-list');
    expect(startSpy).not.toHaveBeenCalled();

    // Truncated unconfirmed
    configsSpy.mockResolvedValueOnce({
      files: [{ path: 'other.yaml', simulation: true }],
      truncated: true,
    });
    await commands.draft.reloadConfigs();
    expect(commands.draftSnapshot().fileStatus).toBe('unconfirmed');
    expect(await commands.startDraft({ requirePassingCheck: false })).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();

    // Empty
    configsSpy.mockResolvedValueOnce({ files: [], truncated: false });
    await commands.draft.reloadConfigs();
    expect(commands.draftSnapshot().fileStatus).toBe('empty');
    expect(await commands.startDraft({ requirePassingCheck: false })).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();

    // Error
    configsSpy.mockRejectedValueOnce(new Error('disk error'));
    await commands.draft.reloadConfigs().catch(() => undefined);
    expect(commands.draftSnapshot().fileStatus).toBe('error');
    expect(await commands.startDraft({ requirePassingCheck: false })).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('preserves preferred speed across draft edits, starts, reruns, and active run speed changes (D7)', async () => {
    await commands.setSpeed(5);
    expect(commands.speedView().preferred).toBe(5);

    // Draft file edit does NOT clear preferred speed
    commands.draft.setFile('forever.yaml');
    await Promise.resolve();
    await Promise.resolve();
    expect(commands.speedView().preferred).toBe(5);

    // A confirmed target speed received from another screen becomes the preference
    status.set({ ...status.get(), run: 'running', run_id: 'other-1' });
    clock.set({ sim_ms: 100, speed: 0.5, actual_speed: 0.5 });
    expect(commands.speedView().preferred).toBe(0.5);
    expect(commands.speedView().effective).toBe(0.5);

    // Active edits only send a pinned request. The confirmed speed stays unchanged until observed.
    const target = { instance: 'inst-1', run_id: 'other-1' };
    await commands.setSpeed(2, target);
    expect(commands.speedView().preferred).toBe(0.5);
    expect(setSpeedSpy).toHaveBeenCalledWith(2, { target });

    // A reset with a stale target is refused before dispatch.
    await commands.resetRun(target);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('manages stagedParameters on LaunchDraft, clears them on file switch, and forwards forceStop({ target })', async () => {
    expect(commands.stagedParameterCount()).toBe(0);
    commands.draft.stageParameters({ 'Engine.engine.mode': 1 });
    expect(commands.stagedParameterCount()).toBe(1);
    expect([...commands.stagedParameters()]).toEqual([['Engine.engine.mode', 1]]);

    // File switch atomically clears FILE_SCOPED_FIELDS including Step-0 parameters
    commands.draft.setFile('forever.yaml');
    expect(commands.stagedParameterCount()).toBe(0);

    commands.draft.stageParameters({ 'Engine.engine.mode': 2 });
    commands.clearStagedParameters();
    expect(commands.stagedParameterCount()).toBe(0);

    const target = { instance: 'inst-1', run_id: 'run-1' };
    commands.forceStop(target);
    expect(forceStopSpy).toHaveBeenCalledWith({ target });
    commands.forceStop();
    expect(forceStopSpy).toHaveBeenCalledWith(undefined);
  });

  it('extracts time_lock metadata safely from CheckResult.raw', () => {
    expect(extractTimeLock(null)).toBeNull();
    const locked = {
      raw: { time_lock: { locked: true, because: ['ETH_EXT', 'CanBridge'] } },
    } as unknown as CheckResult;
    expect(extractTimeLock(locked)).toEqual({ locked: true, because: ['ETH_EXT', 'CanBridge'] });
  });

  it('increments selfRunStartedSeq strictly after start resolves and never on refusal, 409 rejection, or starting()', async () => {
    expect(commands.selfRunStartedSeq()).toBe(0);

    // 1. Pre-validation refusal (staged params + scenario) must not increment
    commands.draft.update({ scenario: 'scenarios/throttle.yaml' });
    await commands.draft.check();
    commands.draft.stageParameters({ 'Engine.engine.mode': 1 });
    await commands.startDraft();
    expect(commands.selfRunStartedSeq()).toBe(0);
    commands.clearStagedParameters();
    commands.draft.update({ scenario: null });
    await commands.draft.check();

    // 2. While POST /api/run is still pending, must not increment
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
    const failedStart = commands.startDraft();
    await Promise.resolve();
    expect(commands.selfRunStartedSeq()).toBe(0);

    // 3. HTTP 409 / ActionError rejection must not increment
    rejectStart(new ActionError('already-running', 'a run is already running', 'refused'));
    await failedStart;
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
    const okStart = commands.startDraft();
    await Promise.resolve();
    expect(commands.selfRunStartedSeq()).toBe(0);

    resolveStart();
    await okStart;
    starting.set(false);
    expect(commands.selfRunStartedSeq()).toBe(1);
  });

  it('surfaces local LaunchDraft start refusal even when front.status.problem is non-null from a prior failed run', async () => {
    status.set({
      ...status.get(),
      run: 'ended',
      problem: { code: 'run-failed', message: 'previous scenario failed' },
    });
    commands.draft.update({ scenario: 'scenarios/throttle.yaml' });
    await commands.draft.check();
    commands.draft.stageParameters({ 'Engine.engine.mode': 1 });

    const ok = await commands.startDraft();
    expect(ok).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();
    expect(commands.failure()).toMatchObject({
      op: 'start',
      problem: { code: 'staged-parameters-with-scenario' },
    });

    // Editing the draft clears the local start failure cleanly
    commands.clearStagedParameters();
    expect(commands.failure()?.problem.code).not.toBe('staged-parameters-with-scenario');
  });

  it('setPreferredSpeed ignores a live edit without sending a time command', async () => {
    status.set({ ...status.get(), run: 'running', run_id: 'active-1' });
    clock.set({ sim_ms: 50, speed: 1, actual_speed: 1 });

    commands.setPreferredSpeed(5);
    expect(commands.speedView().preferred).toBe(1);
    expect(commands.speedView().effective).toBe(1);
    expect(setSpeedSpy).not.toHaveBeenCalled();

    // Explicit live setSpeed still forwards to front.time.setSpeed
    const target = { instance: 'inst-1', run_id: 'active-1' };
    await commands.setSpeed(2, target);
    expect(commands.speedView().preferred).toBe(1);
    expect(setSpeedSpy).toHaveBeenCalledTimes(1);
    expect(setSpeedSpy).toHaveBeenCalledWith(2, { target });
  });

  it('refuses start_paused + scenario locally with localized reason and 0 POST /api/run', async () => {
    commands.draft.update({ scenario: 'scenarios/throttle.yaml', start_paused: true });
    await commands.draft.check();

    expect(commands.draftSnapshot().startRefusal?.code).toBe('start-paused-with-scenario');
    expect(await commands.startDraft()).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();
    expect(commands.failure()).toMatchObject({
      op: 'start',
      localized: true,
      problem: { code: 'start-paused-with-scenario' },
    });

    commands.draft.update({ start_paused: false });
    await commands.draft.check();
    expect(await commands.startDraft()).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(1);
  });
});
