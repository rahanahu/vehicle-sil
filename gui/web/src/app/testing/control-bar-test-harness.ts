// ControlBar（ヘッダーの操作帯）の試験用に、SimulationTime / RunCommands / ServerConnection の偽物を一式で作る。
// app.spec.ts の App 全体と ControlBar 単体の試験が共有する。偽物は「状態の signal」と「呼ばれた記録」だけを持ち、
// 製品の判断（FreeRun の除外規則、予約の消去など）は持たない: それは LaunchDraft と本物の RunCommands の試験が見る。
import { Provider, signal } from '@angular/core';
import type {
  CheckResult,
  DraftSpeed,
  FrontStatus,
  LaunchDraftSnapshot,
  Reason,
  RunTarget,
  Speed,
  SpeedPreferenceRealTimeLock,
  SpeedPreferenceView,
} from '@vehicle-sil/gui-client';
import {
  DEFAULT_LAUNCH_DRAFT_SELECTION,
  DEFAULT_LAUNCH_DRAFT_VALIDATION,
} from '@vehicle-sil/gui-client/ui';
import type { ConnectionState, SessionView } from '@vehicle-sil/gui-client/low';
import { RunCommands } from '../core/session/run-commands';
import { ServerConnection } from '../core/session/server-connection';
import { DEFAULT_STEP_MS, SimulationTime } from '../core/session/simulation-time';
import { ACTION_GUARD } from '../run/run-outcome';
import { mockRunInputLifetime } from './run-input-lifetime-mock';

type ControlReason = { code: string; message: string } | null;
export interface FakeControl {
  ok: boolean;
  reason: ControlReason;
  caution: null;
}
export interface FakeControls {
  start: FakeControl;
  stop: FakeControl;
  force_stop: FakeControl;
  pause: FakeControl;
  resume: FakeControl;
  run_until: FakeControl;
  step: FakeControl & { min_ms: number; max_ms: number };
  speed: FakeControl & { min: number; max: number; fastest: boolean };
}
export type ControlName = keyof FakeControls;

export const NOT_RUNNING: ControlReason = { code: 'not-running', message: 'not running' };

/** 押せる操作。 */
export const OK_CONTROL: FakeControl = { ok: true, reason: null, caution: null };

export function idleControls(): FakeControls {
  const blocked = { ok: false, reason: NOT_RUNNING, caution: null } as const;
  return {
    start: { ok: false, reason: null, caution: null },
    stop: { ...blocked },
    force_stop: { ...blocked },
    pause: { ...blocked },
    resume: { ...blocked },
    run_until: { ...blocked },
    step: { ...blocked, min_ms: 1, max_ms: 60000 },
    speed: { ...blocked, min: 0.01, max: 1000, fastest: true },
  };
}

export function onlineStatus(fields: Partial<FrontStatus> = {}): FrontStatus {
  const { target = null, ...rest } = fields;
  return {
    link: 'online',
    run: 'none',
    run_id: null,
    target,
    file: null,
    result: null,
    problem: null,
    ...rest,
  };
}

export interface FakeDraftInit {
  file?: string | null;
  scenario?: string | null;
  freeRun?: boolean;
  startRefusal?: Reason | null;
  checkPassed?: boolean;
  timeLock?: SpeedPreferenceRealTimeLock | null;
}

const PASSING_CHECK = {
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

export function makeDraftSnapshot(init: FakeDraftInit = {}): LaunchDraftSnapshot {
  const file = init.file === undefined ? 'sim.yaml' : init.file;
  const scenario = init.scenario ?? null;
  const freeRun = init.freeRun ?? false;
  const effectiveScenario = freeRun ? null : scenario;
  const startRefusal =
    init.startRefusal !== undefined
      ? init.startRefusal
      : file === null
        ? { code: 'file-unselected', message: 'select a configuration file before starting' }
        : null;
  const checkPassed = init.checkPassed ?? true;
  const req =
    file !== null
      ? {
          file,
          intent: effectiveScenario ? { scenario: effectiveScenario } : {},
          key: JSON.stringify({ file, scenario: effectiveScenario }),
        }
      : null;
  return {
    revision: 1,
    canEdit: true,
    mode: 'selector',
    checkMode: 'auto',
    selection: {
      ...DEFAULT_LAUNCH_DRAFT_SELECTION,
      file: file !== null ? { kind: 'explicit', file } : { kind: 'unset' },
      scenario,
      freeRun,
    },
    validation: DEFAULT_LAUNCH_DRAFT_VALIDATION,
    file,
    fileStatus: file !== null ? 'confirmed' : 'unselected',
    configs: {
      status: 'loaded',
      files: file !== null ? [file] : [],
      truncated: false,
      error: null,
    },
    scenario: effectiveScenario,
    scenarioStatus: effectiveScenario !== null ? 'confirmed' : 'none',
    scenarios: {
      status: 'loaded',
      file: file ?? 'sim.yaml',
      items: [],
      truncated: false,
      error: null,
    },
    check: {
      status: checkPassed && req !== null ? 'ready' : 'idle',
      key: req?.key ?? null,
      matchesCurrent: checkPassed && req !== null,
      result: checkPassed && req !== null ? PASSING_CHECK : null,
      timeLock: init.timeLock
        ? { locked: init.timeLock.locked, because: init.timeLock.because }
        : null,
      reason: null,
      error: null,
    },
    checkRequest: req,
    startRequest: startRefusal === null ? req : null,
    startRefusal,
    blockingReasons: startRefusal ? [startRefusal] : [],
    canStart: startRefusal === null && req !== null,
    launchPhase: 'idle',
    disposed: false,
  };
}

export interface ControlBarMockInit {
  status?: Partial<FrontStatus>;
  session?: SessionView | null;
  connectionState?: ConnectionState;
  target?: RunTarget | null;
  speed?: Speed;
  preferredSpeed?: DraftSpeed | null;
  realTimeLock?: SpeedPreferenceRealTimeLock | null;
  paused?: boolean | null;
  draft?: FakeDraftInit;
  onRunPage?: boolean;
  otherSelection?: boolean;
  staged?: ReadonlyMap<string, number | boolean | string>;
  controls?: { [K in ControlName]?: Partial<FakeControls[K]> };
  failure?: unknown;
  disconnectStartError?: string | null;
}

/** 操作の記録（ControlBar が偽物のどの口を、どの引数で呼んだか）。 */
export interface ControlBarCalls {
  setSpeed: { value: DraftSpeed; target: RunTarget | null | undefined }[];
  startDraft: number;
  setFreeRun: boolean[];
  pause: (RunTarget | null | undefined)[];
  resume: (RunTarget | null | undefined)[];
  step: { ms: number; target: RunTarget | null | undefined }[];
  stop: number;
  forceStop: (RunTarget | undefined)[];
  disconnectAndStart: number;
  clearStaged: number;
}

export function createControlBarMocks(init: ControlBarMockInit = {}) {
  const target = signal<RunTarget | null>(init.target ?? null);
  const stepText = signal(String(DEFAULT_STEP_MS));
  const simMs = signal<number | null>(null);
  const speed = signal<Speed>(init.speed ?? null);
  const actualSpeed = signal<number | null>(null);
  const paused = signal<boolean | null>(init.paused ?? null);
  const paced = signal(false);
  const behind = signal(false);
  const lateness = signal<{
    lateSteps: number;
    maxLateMs: number;
    slippedMs: number;
    lateMs: number;
  } | null>(null);

  const connectionState = signal<ConnectionState>(init.connectionState ?? 'open');
  const session = signal<SessionView | null>(init.session ?? null);
  const status = signal<FrontStatus>(onlineStatus(init.status));
  const starting = signal(false);
  const stopping = signal<'stop' | 'force' | null>(null);
  const draftSnapshot = signal<LaunchDraftSnapshot>(makeDraftSnapshot(init.draft));
  const preferredSpeed = signal<DraftSpeed | null>(init.preferredSpeed ?? null);
  const realTimeLock = signal<SpeedPreferenceRealTimeLock | null>(
    init.realTimeLock ?? init.draft?.timeLock ?? null,
  );
  const speedView = signal<SpeedPreferenceView>({
    preferred: preferredSpeed(),
    effective: realTimeLock()?.locked ? 1 : (preferredSpeed() ?? 1),
    actual: null,
    limits: { min: 0.01, max: 1000, defaultSpeed: 1, fastest: true },
    realTimeLock: realTimeLock(),
    disposed: false,
  });
  const syncSpeedView = () => {
    const lock = realTimeLock();
    const pref = preferredSpeed();
    speedView.set({
      preferred: pref,
      effective: lock?.locked ? 1 : (pref ?? 1),
      actual: null,
      limits: { min: 0.01, max: 1000, defaultSpeed: 1, fastest: true },
      realTimeLock: lock,
      disposed: false,
    });
  };
  const onRunPage = signal(init.onRunPage ?? false);
  const otherSelection = signal(init.otherSelection ?? false);
  const staged = signal<ReadonlyMap<string, number | boolean | string>>(init.staged ?? new Map());
  const failure = signal<unknown>(init.failure ?? null);
  const disconnectStartError = signal<string | null>(init.disconnectStartError ?? null);

  const controlSet = signal<FakeControls>(idleControls());
  const setControl = <K extends ControlName>(name: K, patch: Partial<FakeControls[K]>) =>
    controlSet.update((all) => ({ ...all, [name]: { ...all[name], ...patch } }));
  for (const [name, patch] of Object.entries(init.controls ?? {})) {
    setControl(name as ControlName, patch);
  }
  const controls = () => controlSet();

  const calls: ControlBarCalls = {
    setSpeed: [],
    startDraft: 0,
    setFreeRun: [],
    pause: [],
    resume: [],
    step: [],
    stop: 0,
    forceStop: [],
    disconnectAndStart: 0,
    clearStaged: 0,
  };

  const time = {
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
      calls.pause.push(runTarget);
      return Promise.resolve();
    },
    resume: (runTarget?: RunTarget | null) => {
      calls.resume.push(runTarget);
      return Promise.resolve();
    },
    step: (ms: number, runTarget?: RunTarget | null) => {
      calls.step.push({ ms, target: runTarget });
      return Promise.resolve();
    },
    setSpeed: (value: DraftSpeed, runTarget?: RunTarget | null) => {
      calls.setSpeed.push({ value, target: runTarget });
      return Promise.resolve();
    },
  };
  const runCommands = {
    status,
    starting,
    stopping,
    resetting: signal(false),
    resetRun: () => Promise.resolve(),
    controls,
    draftSnapshot,
    speedView,
    preferredSpeed,
    onRunPage,
    otherSelection,
    draft: {
      get: draftSnapshot,
      setFreeRun: (enabled: boolean) => {
        calls.setFreeRun.push(enabled);
        draftSnapshot.update((snap) => ({
          ...snap,
          selection: { ...snap.selection, freeRun: enabled },
          scenario: enabled ? null : snap.selection.scenario,
        }));
      },
    },
    setSpeed: (value: DraftSpeed, runTarget?: RunTarget | null) => {
      calls.setSpeed.push({ value, target: runTarget });
      preferredSpeed.set(value);
      syncSpeedView();
      return Promise.resolve();
    },
    stagedParameters: staged,
    clearStagedParameters: () => {
      calls.clearStaged += 1;
      staged.set(new Map());
    },
    failure,
    clearLocalStartError: () => failure.set(null),
    disconnectingAndStarting: signal(false),
    disconnectStartError,
    disconnectStartErrorEnglish: signal(false),
    clearDisconnectStartError: () => disconnectStartError.set(null),
    disconnectMonitorAndStart: () => {
      calls.disconnectAndStart += 1;
      return Promise.resolve(true);
    },
    startDraft: () => {
      calls.startDraft += 1;
      return Promise.resolve(true);
    },
    stop: () => {
      calls.stop += 1;
    },
    forceStop: (runTarget?: RunTarget) => calls.forceStop.push(runTarget),
  };
  const server = { connectionState, session, currentTarget: () => target() };

  return {
    // SimulationTime
    target,
    stepText,
    simMs,
    speed,
    actualSpeed,
    paused,
    paced,
    behind,
    lateness,
    // ServerConnection
    connectionState,
    session,
    // RunCommands
    status,
    starting,
    stopping,
    draftSnapshot,
    speedView,
    preferredSpeed,
    realTimeLock,
    syncSpeedView,
    onRunPage,
    otherSelection,
    staged,
    failure,
    disconnectStartError,
    // controls
    setControl,
    calls,
    time,
    runCommands,
    server,
  };
}

export type ControlBarMocks = ReturnType<typeof createControlBarMocks>;

/** `imports: [ControlBar]`（または App）に足す providers。actionGuard は強制停止の誤操作防止の待ち（既定は無し）。 */
export function controlBarProviders(mocks: ControlBarMocks, actionGuard = 0): Provider[] {
  return [
    { provide: ACTION_GUARD, useValue: actionGuard },
    mockRunInputLifetime(mocks.target),
    { provide: ServerConnection, useValue: mocks.server },
    { provide: SimulationTime, useValue: mocks.time },
    { provide: RunCommands, useValue: mocks.runCommands },
  ];
}
