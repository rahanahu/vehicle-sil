// ControlBar（ヘッダーの操作帯）の試験用に、SimulationTime / RunCommands / ServerConnection の偽物を一式で作る。
// app.spec.ts の App 全体と ControlBar 単体の試験が共有する。偽物は「状態の signal」と「呼ばれた記録」だけを持ち、
// 製品の判断（FreeRun で意図から何を落とすか、予約の消去で失敗が消えるか等）は持たない: それは本物の RunCommands の試験が見る。
import { Provider, signal } from '@angular/core';
import {
  ConnectionState,
  FrontStatus,
  RunTarget,
  SessionView,
  Speed,
} from '@vehicle-sil/gui-client';
import { RunCommands } from '../core/session/run-commands';
import { ServerConnection } from '../core/session/server-connection';
import { DEFAULT_STEP_MS, SimulationTime } from '../core/session/simulation-time';
import { ACTION_GUARD } from '../run/run-outcome';

type Reason = { code: string; message: string } | null;
export interface FakeControl {
  ok: boolean;
  reason: Reason;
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

export const NOT_RUNNING: Reason = { code: 'not-running', message: 'not running' };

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

export interface ControlBarMockInit {
  status?: Partial<FrontStatus>;
  session?: SessionView | null;
  connectionState?: ConnectionState;
  target?: RunTarget | null;
  speed?: Speed;
  paused?: boolean | null;
  launchDraft?: Record<string, unknown> | null;
  staged?: ReadonlyMap<string, number | boolean | string>;
  controls?: { [K in ControlName]?: Partial<FakeControls[K]> };
  failure?: unknown;
  disconnectStartError?: string | null;
}

/** 操作の記録（ControlBar が偽物のどの口を、どの引数で呼んだか）。 */
export interface ControlBarCalls {
  setSpeed: { value: number | 'max'; target: RunTarget | null | undefined }[];
  start: { intent: Record<string, unknown>; file: string }[];
  pause: (RunTarget | null | undefined)[];
  resume: (RunTarget | null | undefined)[];
  step: { ms: number; target: RunTarget | null | undefined }[];
  stop: number;
  forceStop: (RunTarget | undefined)[];
  disconnectAndStart: { intent: Record<string, unknown>; file: string }[];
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
  const launchDraft = signal<Record<string, unknown> | null>(init.launchDraft ?? null);
  const draftSpeed = signal<number | 'max' | undefined>(undefined);
  const freeRunOverride = signal(false);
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
    start: [],
    pause: [],
    resume: [],
    step: [],
    stop: 0,
    forceStop: [],
    disconnectAndStart: [],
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
    setSpeed: (value: number | 'max', runTarget?: RunTarget | null) => {
      calls.setSpeed.push({ value, target: runTarget });
      return Promise.resolve();
    },
  };
  const runCommands = {
    status,
    starting,
    stopping,
    controls,
    launchDraft,
    draftSpeed,
    setDraftSpeed: (value: number | 'max' | undefined) => draftSpeed.set(value),
    freeRunOverride,
    toggleFreeRunOverride: () => freeRunOverride.update((value) => !value),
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
    disconnectMonitorAndStart: (intent: Record<string, unknown>, file: string) => {
      calls.disconnectAndStart.push({ intent, file });
      return Promise.resolve();
    },
    start: (intent: Record<string, unknown>, file: string) => {
      calls.start.push({ intent, file });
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
    launchDraft,
    draftSpeed,
    freeRunOverride,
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
    { provide: ServerConnection, useValue: mocks.server },
    { provide: SimulationTime, useValue: mocks.time },
    { provide: RunCommands, useValue: mocks.runCommands },
  ];
}
