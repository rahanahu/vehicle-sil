// Stateful, DOM-independent launch draft coordinator (`createLaunchDraft`).
// Owns config/scenario list loading, revision-guarded async checks, running-edit deferred checks,
// and pre-send vs post-send abort-safe start / disconnectMonitorAndStart orchestration.
import { actionError } from './front-actions';
import {
  ActionError,
  type AbortSignalLike,
  type Front,
  type Reason,
  type RunHandle,
  type RunStartOptions,
  type RunState,
  type StagedParameterInput,
} from './front-types';
import {
  buildCanonicalLaunchRequest,
  createInitialLaunchDraftState,
  reduceLaunchDraft,
  resolveDefaultFileSelection,
  type CanonicalCheckRequest,
  type CanonicalStartRequest,
  type ConfigsListState,
  type DraftCheckStatus,
  type DraftFileStatus,
  type DraftScenarioStatus,
  type DraftSpeed,
  type LaunchCheckMode,
  type LaunchDraftAction,
  type LaunchDraftCoreState,
  type LaunchDraftPatch,
  type LaunchDraftSelection,
  type LaunchDraftValidation,
  type LaunchFileMode,
  type RealTimeLockInfo,
  type ScenarioSelection,
  type ScenariosListState,
  type SpeedLimitsInfo,
} from './launch-draft-rules';
import type { CheckResult, ScenarioFile } from './protocol';
import { type ErrorSink, type Readable, Writable, rethrowLater } from './values';
import type { VariableRef } from './variables';

/** Check state projection inside `LaunchDraftSnapshot`. */
export interface LaunchDraftCheckSnapshot {
  readonly status: DraftCheckStatus;
  readonly key: string | null;
  readonly matchesCurrent: boolean;
  readonly result: CheckResult | null;
  readonly timeLock: RealTimeLockInfo | null;
  readonly reason: Reason | null;
  readonly error: ActionError | null;
}

/** Reactive snapshot exposed by `LaunchDraft`. */
export interface LaunchDraftSnapshot {
  readonly revision: number;
  readonly mode: LaunchFileMode;
  readonly checkMode: LaunchCheckMode;
  readonly selection: LaunchDraftSelection;
  readonly validation: LaunchDraftCoreState['validation'];
  readonly file: string | null;
  readonly fileStatus: DraftFileStatus;
  readonly configs: ConfigsListState;
  readonly scenario: string | null;
  readonly scenarioStatus: DraftScenarioStatus;
  readonly scenarios: ScenariosListState;
  readonly check: LaunchDraftCheckSnapshot;
  readonly checkRequest: CanonicalCheckRequest | null;
  readonly startRequest: CanonicalStartRequest | null;
  readonly startRefusal: Reason | null;
  readonly blockingReasons: readonly Reason[];
  readonly canStart: boolean;
  readonly disconnectingMonitor: boolean;
  readonly disposed: boolean;
}

/** Options accepted by `createLaunchDraft()`. */
export interface LaunchDraftOptions {
  readonly mode?: LaunchFileMode | undefined;
  /** Required non-empty path when `mode === 'fixed'`. */
  readonly file?: string | undefined;
  /**
   * `'none'` (default): stay unselected until explicit `setFile()` or `resetToDefault()`.
   * `'default'`: apply default selection once on first loaded configs while `selection.file.kind === 'unset'`.
   */
  readonly initialFilePolicy?: 'none' | 'default' | undefined;
  readonly checkMode?: LaunchCheckMode | undefined;
  readonly checkDelayMs?: number | undefined;
  /** Defer automatic `POST /api/check` while a run is active, then auto-check latest conditions once idle and online. */
  readonly deferCheckWhileRunning?: boolean | undefined;
  /**
   * `'auto'` (default): automatically fetch `GET /api/scenarios` when a file becomes confirmed.
   * `'on-demand'`: leave scenarios `'idle'` until `reloadScenarios()` is called.
   */
  readonly loadScenarios?: 'auto' | 'on-demand' | undefined;
  /**
   * Optional one-way preferred speed readable (preferred-only, never `SpeedPreferenceView` / `realTimeLock`).
   * Never owned or mutated by `LaunchDraft`.
   */
  readonly preferredSpeed?: Readable<DraftSpeed | null> | undefined;
  /** Initial draft fields applied atomically before the first snapshot. */
  readonly initial?:
    | (Partial<Omit<LaunchDraftSelection, 'file' | 'scenario' | 'parameters'>> & {
        readonly scenario?: ScenarioSelection | undefined;
        readonly parameters?: StagedParameterInput | undefined;
      })
    | undefined;
  /** Receives errors thrown by subscribers. */
  readonly onError?: ErrorSink | undefined;
}

/** Options for `LaunchDraft.start()`. */
export interface LaunchDraftStartOptions extends Omit<RunStartOptions, 'file' | 'parameters'> {
  readonly requirePassingCheck?: boolean | undefined;
}

/** Options for `LaunchDraft.disconnectMonitorAndStart()`. */
export interface LaunchDraftDisconnectStartOptions extends LaunchDraftStartOptions {
  readonly monitorTimeoutMs?: number | undefined;
}

/** DOM-independent stateful LaunchDraft coordinator (`Readable<LaunchDraftSnapshot>`). */
export interface LaunchDraft extends Readable<LaunchDraftSnapshot> {
  // File selection
  setFile(file: string): void;
  clearFile(): void;
  resetToDefault(): boolean;
  reloadConfigs(): Promise<readonly string[]>;
  enableSelectorMode(options?: {
    readonly initialFilePolicy?: 'none' | 'default' | undefined;
  }): void;

  // Tight mutation surface (all via reduceLaunchDraft with atomic commit before notify)
  update(patch: LaunchDraftPatch): void;
  setFreeRun(enabled: boolean): void;
  setConnect(network: string, target: string | 'none'): void;
  stageParameters(writes: StagedParameterInput): void;
  clearStagedParameters(targets?: readonly (string | VariableRef)[]): void;
  setValidation(validation: LaunchDraftValidation): void;
  reset(): void;

  // Async operations
  reloadScenarios(): Promise<readonly ScenarioFile[]>;
  check(options?: {
    readonly fresh?: boolean | undefined;
    readonly signal?: AbortSignalLike | undefined;
  }): Promise<CheckResult>;
  start(options?: LaunchDraftStartOptions): Promise<RunHandle>;
  disconnectMonitorAndStart(options?: LaunchDraftDisconnectStartOptions): Promise<RunHandle>;

  /** Releases timers, AbortControllers, and subscriptions owned by this draft (never closes `front`). */
  dispose(): void;
}

const IDLE_CONFIGS: ConfigsListState = Object.freeze({
  status: 'idle',
  files: Object.freeze([]),
  truncated: false,
  error: null,
});

const IDLE_SCENARIOS: ScenariosListState = Object.freeze({
  status: 'idle',
  file: null,
  items: Object.freeze([]),
  truncated: false,
  error: null,
});

const DEFERRED_RUNNING_REASON: Reason = Object.freeze({
  code: 'check-deferred-while-running',
  message: 'configuration check is deferred while a simulation is running',
});

const DEFAULT_MONITOR_TIMEOUT_MS = 2_000;

function isRunBusyForDraft(run: RunState): boolean {
  return (
    run === 'starting' ||
    run === 'waiting' ||
    run === 'running' ||
    run === 'paused' ||
    run === 'stopping'
  );
}

function isMonitorBlockReason(reason: Reason | null | undefined): boolean {
  if (!reason) return false;
  if (reason.code === 'can-monitor-active') return true;
  return reason.code === 'already-running' && /external CAN monitor/i.test(reason.message);
}

function abortedReason(signal: AbortSignalLike | undefined, fallbackMessage: string): ActionError {
  const reason = signal?.reason;
  if (reason instanceof ActionError) return reason;
  const message =
    reason instanceof Error && reason.name !== 'AbortError' && reason.message
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : fallbackMessage;
  return new ActionError('aborted', message, 'refused');
}

function validateCheckGate(
  snapshot: LaunchDraftSnapshot,
  requirePassingCheck: boolean | undefined,
): ActionError | null {
  if (!requirePassingCheck) return null;
  if (
    !snapshot.check.matchesCurrent ||
    snapshot.check.status !== 'ready' ||
    !snapshot.check.result
  ) {
    return new ActionError(
      'check-stale',
      'configuration check is not up to date for the current launch draft',
      'refused',
    );
  }
  if (snapshot.check.result.result !== 'passed') {
    return new ActionError(
      'check-failed',
      'configuration check did not pass for the current launch draft',
      'refused',
      snapshot.check.result.findings,
    );
  }
  return null;
}

/** Creates an independent `LaunchDraft` instance bound to `front` (never closes `front` on `dispose()`). */
export function createLaunchDraft(front: Front, options?: LaunchDraftOptions): LaunchDraft {
  const onError = options?.onError ?? rethrowLater;
  let mode: LaunchFileMode = options?.mode ?? 'selector';
  const fixedFile = mode === 'fixed' ? (options?.file ?? null) : null;
  if (mode === 'fixed' && (typeof fixedFile !== 'string' || fixedFile.length === 0)) {
    throw new ActionError(
      'invalid-argument',
      "mode 'fixed' requires a non-empty options.file",
      'refused',
    );
  }

  let initialFilePolicy: 'none' | 'default' = options?.initialFilePolicy ?? 'none';
  let initialDefaultApplied = false;
  const checkMode: LaunchCheckMode = options?.checkMode ?? 'on-demand';
  const checkDelayMs = options?.checkDelayMs ?? 250;
  if (!Number.isFinite(checkDelayMs) || checkDelayMs < 0) {
    throw new ActionError(
      'invalid-argument',
      'options.checkDelayMs must be a finite number >= 0',
      'refused',
    );
  }
  const deferCheckWhileRunning = options?.deferCheckWhileRunning ?? checkMode === 'auto';
  const loadScenarios = options?.loadScenarios ?? 'auto';
  const preferredSpeedSource = options?.preferredSpeed ?? null;

  let coreState: LaunchDraftCoreState = createInitialLaunchDraftState(options?.initial, fixedFile);
  let revision = 0;
  let disposed = false;

  let configsState: ConfigsListState = IDLE_CONFIGS;
  let configsSeq = 0;
  let configsAbort: AbortController | null = null;

  let scenariosState: ScenariosListState = IDLE_SCENARIOS;
  let scenariosSeq = 0;
  let scenariosAbort: AbortController | null = null;

  let checkResult: CheckResult | null = null;
  let checkResultKey: string | null = null;
  let checkResultScenario: string | null = null;
  let lastCheckedConnect: Readonly<Record<string, string>> = {};
  let checkError: ActionError | null = null;
  let checkErrorKey: string | null = null;
  let checkInFlightKey: string | null = null;
  let checkInFlightIsAuto = false;
  let checkSeq = 0;
  let checkAbort: AbortController | null = null;

  let autoCheckTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduledAutoCheckKey: string | null = null;

  let preStartInFlight = false;
  let disconnectingMonitor = false;

  // Internal synchronous listeners for pre-send abort on draft mutation or dispose
  const mutationListeners = new Set<(cause: 'draft-changed' | 'closed') => void>();

  let lastObservedConfirmedFile: string | null = null;
  let lastObservedLink = front.status.get().link;

  const notifyInternalAbort = (cause: 'draft-changed' | 'closed'): void => {
    for (const fn of [...mutationListeners]) {
      fn(cause);
    }
  };

  const cancelAutoCheckTimer = (): void => {
    if (autoCheckTimer !== null) {
      clearTimeout(autoCheckTimer);
      autoCheckTimer = null;
    }
    scheduledAutoCheckKey = null;
  };

  const abortInFlightCheck = (reason: ActionError): void => {
    checkSeq += 1;
    checkInFlightKey = null;
    checkInFlightIsAuto = false;
    const ac = checkAbort;
    checkAbort = null;
    ac?.abort(reason);
  };

  const abortInFlightScenarios = (reason: ActionError): void => {
    scenariosSeq += 1;
    const ac = scenariosAbort;
    scenariosAbort = null;
    ac?.abort(reason);
  };

  const clearCheckForFileChange = (): void => {
    cancelAutoCheckTimer();
    abortInFlightCheck(
      new ActionError('draft-changed', 'configuration file changed during check', 'refused'),
    );
    checkResult = null;
    checkResultKey = null;
    checkResultScenario = null;
    lastCheckedConnect = {};
    checkError = null;
    checkErrorKey = null;
  };

  const currentSpeedLimits = (): SpeedLimitsInfo => {
    const lowLimits = front.low.limits.get();
    return {
      min: lowLimits.speed_min,
      max: lowLimits.speed_max,
      defaultSpeed: lowLimits.speed_default,
      fastest: lowLimits.speed_min !== lowLimits.speed_max,
    };
  };

  const currentStatusFile = (): string | null =>
    front.status.get().file ?? front.low.app.get()?.initial_file ?? null;

  const buildSnapshot = (): LaunchDraftSnapshot => {
    // Always read front.status and front.controls fresh together inside one recompute.
    const status = front.status.get();
    const controls = front.controls.get();
    const statusFile = status.file ?? front.low.app.get()?.initial_file ?? null;
    const preferredSpeed = preferredSpeedSource ? preferredSpeedSource.get() : null;

    const built = buildCanonicalLaunchRequest(coreState, {
      mode,
      fixedFile,
      configs: configsState,
      scenarios: scenariosState,
      statusFile,
      preferredSpeed,
      speedLimits: currentSpeedLimits(),
      checkResult,
      checkResultScenario,
      lastCheckedConnect,
    });

    const reqKey = built.checkRequest?.key ?? null;
    const matchesCurrent =
      reqKey !== null && checkResult !== null && checkResultKey === reqKey && checkError === null;

    let checkStatus: DraftCheckStatus;
    let checkReason: Reason | null = null;
    let visibleError: ActionError | null = null;

    if (reqKey === null) {
      checkStatus = 'idle';
    } else if (checkInFlightKey === reqKey) {
      checkStatus = 'loading';
    } else if (matchesCurrent) {
      checkStatus = 'ready';
    } else if (checkError !== null && checkErrorKey === reqKey) {
      checkStatus = 'error';
      visibleError = checkError;
    } else if (checkMode === 'auto' && deferCheckWhileRunning && isRunBusyForDraft(status.run)) {
      checkStatus = 'deferred';
      checkReason = DEFERRED_RUNNING_REASON;
    } else if (checkMode === 'auto' && status.link !== 'online') {
      checkStatus = 'deferred';
      checkReason = Object.freeze({
        code: status.link,
        message: 'configuration check is deferred until connected to the server',
      });
    } else if (checkResult !== null) {
      checkStatus = 'stale';
    } else {
      checkStatus = 'idle';
    }

    const canStart =
      !disposed &&
      !disconnectingMonitor &&
      built.startRequest !== null &&
      built.startRefusal === null &&
      controls.start.ok;

    return Object.freeze({
      revision,
      mode,
      checkMode,
      selection: coreState.selection,
      validation: coreState.validation,
      file: built.file,
      fileStatus: built.fileStatus,
      configs: configsState,
      scenario: built.scenario,
      scenarioStatus: built.scenarioStatus,
      scenarios: scenariosState,
      check: Object.freeze({
        status: checkStatus,
        key: checkResultKey,
        matchesCurrent,
        result: checkResult,
        timeLock: built.effectiveTimeLock,
        reason: checkReason,
        error: visibleError,
      }),
      checkRequest: built.checkRequest,
      startRequest: built.startRequest,
      startRefusal: built.startRefusal,
      blockingReasons: built.blockingReasons,
      canStart,
      disconnectingMonitor,
      disposed,
    });
  };

  const snapshotWritable = new Writable<LaunchDraftSnapshot>(buildSnapshot(), Object.is, onError);

  const commit = (): LaunchDraftSnapshot => {
    const next = buildSnapshot();
    snapshotWritable.set(next);
    return next;
  };

  const runCheckInternal = (opts: {
    readonly fresh: boolean;
    readonly auto: boolean;
    readonly signal?: AbortSignalLike | undefined;
  }): Promise<CheckResult> => {
    if (disposed) {
      return Promise.reject(new ActionError('closed', 'the launch draft was disposed', 'refused'));
    }
    if (opts.signal?.aborted) {
      return Promise.reject(abortedReason(opts.signal, 'the check was aborted before it was sent'));
    }

    const snap = buildSnapshot();
    const req = snap.checkRequest;
    if (req === null) {
      const refusal = snap.startRefusal ?? {
        code: 'file-unselected',
        message: 'select a configuration file before checking',
      };
      return Promise.reject(new ActionError(refusal.code, refusal.message, 'refused'));
    }

    cancelAutoCheckTimer();
    const entryRevision = revision;
    const reqScenario = snap.scenario;
    const reqConnect = snap.selection.connect;
    const seq = ++checkSeq;

    const prevAc = checkAbort;
    const ac = new AbortController();
    checkAbort = ac;
    checkInFlightKey = req.key;
    checkInFlightIsAuto = opts.auto;
    checkError = null;
    checkErrorKey = null;
    prevAc?.abort(new ActionError('aborted', 'check was superseded by a newer check', 'refused'));

    // Commit loading state before dispatching HTTP
    commit();

    let callerAborted = false;
    let draftAbortCause: 'draft-changed' | 'closed' | null = null;
    let settled = false;

    return new Promise<CheckResult>((resolve, reject) => {
      const cleanupListeners = () => {
        mutationListeners.delete(onDraftAbort);
        if (opts.signal) {
          try {
            opts.signal.removeEventListener('abort', onCallerAbort);
          } catch {
            // Ignore removeEventListener errors during cleanup.
          }
        }
      };

      const rejectImmediate = (err: ActionError) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(err);
      };

      const onCallerAbort = () => {
        callerAborted = true;
        const err = abortedReason(opts.signal, 'the check was aborted');
        ac.abort(err);
        if (seq === checkSeq) {
          checkInFlightKey = null;
          checkInFlightIsAuto = false;
          checkAbort = null;
          if (!disposed) commit();
        }
        rejectImmediate(err);
      };
      const onDraftAbort = (cause: 'draft-changed' | 'closed') => {
        draftAbortCause = cause;
        const err = new ActionError(
          cause,
          cause === 'closed'
            ? 'the launch draft was disposed during check'
            : 'launch draft changed during check',
          'refused',
        );
        ac.abort(err);
        rejectImmediate(err);
      };

      opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
      mutationListeners.add(onDraftAbort);

      const checkOptions: { file: string; signal: AbortSignal; fresh?: boolean } = {
        file: req.file,
        signal: ac.signal,
        ...(opts.fresh ? { fresh: true } : {}),
      };

      front.check(req.intent, checkOptions).then(
        (result) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          if (disposed || draftAbortCause === 'closed') {
            reject(new ActionError('closed', 'the launch draft was disposed', 'refused'));
            return;
          }
          if (draftAbortCause === 'draft-changed' || revision !== entryRevision) {
            reject(
              new ActionError('draft-changed', 'launch draft changed during check', 'refused'),
            );
            return;
          }
          if (callerAborted || opts.signal?.aborted) {
            if (seq === checkSeq) {
              checkInFlightKey = null;
              checkInFlightIsAuto = false;
              checkAbort = null;
              commit();
            }
            reject(abortedReason(opts.signal, 'the check was aborted'));
            return;
          }
          if (seq !== checkSeq) {
            reject(new ActionError('aborted', 'check was superseded by a newer check', 'refused'));
            return;
          }
          checkInFlightKey = null;
          checkInFlightIsAuto = false;
          checkAbort = null;
          checkResult = result;
          checkResultKey = req.key;
          checkResultScenario = reqScenario;
          lastCheckedConnect = reqConnect;
          checkError = null;
          checkErrorKey = null;
          const updated = commit();
          // If newly discovered time_lock omitted `speed`, re-schedule auto-check once to converge cleanly.
          maybeScheduleAutoCheck(updated);
          resolve(result);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          if (disposed || draftAbortCause === 'closed') {
            reject(new ActionError('closed', 'the launch draft was disposed', 'refused'));
            return;
          }
          if (draftAbortCause === 'draft-changed' || revision !== entryRevision) {
            reject(
              new ActionError('draft-changed', 'launch draft changed during check', 'refused'),
            );
            return;
          }
          if (callerAborted || opts.signal?.aborted) {
            if (seq === checkSeq) {
              checkInFlightKey = null;
              checkInFlightIsAuto = false;
              checkAbort = null;
              commit();
            }
            reject(abortedReason(opts.signal, 'the check was aborted'));
            return;
          }
          if (seq !== checkSeq) {
            reject(new ActionError('aborted', 'check was superseded by a newer check', 'refused'));
            return;
          }
          const err = actionError(error);
          checkInFlightKey = null;
          checkInFlightIsAuto = false;
          checkAbort = null;
          checkError = err;
          checkErrorKey = req.key;
          commit();
          reject(err);
        },
      );
    });
  };

  const maybeScheduleAutoCheck = (snap: LaunchDraftSnapshot): void => {
    if (disposed || checkMode !== 'auto') {
      cancelAutoCheckTimer();
      return;
    }
    const req = snap.checkRequest;
    if (req === null) {
      cancelAutoCheckTimer();
      if (checkInFlightIsAuto) {
        abortInFlightCheck(
          new ActionError('draft-changed', 'check request became unavailable', 'refused'),
        );
      }
      return;
    }
    if (snap.check.matchesCurrent) {
      cancelAutoCheckTimer();
      return;
    }
    const status = front.status.get();
    if (deferCheckWhileRunning && isRunBusyForDraft(status.run)) {
      cancelAutoCheckTimer();
      if (checkInFlightIsAuto && checkInFlightKey !== req.key) {
        abortInFlightCheck(
          new ActionError('draft-changed', 'auto-check deferred while running', 'refused'),
        );
      }
      return;
    }
    if (status.link !== 'online') {
      cancelAutoCheckTimer();
      return;
    }
    // Do not auto-retry the exact same failing key until draft changes or link reconnects.
    if (checkError !== null && checkErrorKey === req.key) {
      cancelAutoCheckTimer();
      return;
    }
    if (checkInFlightKey === req.key) {
      cancelAutoCheckTimer();
      return;
    }
    if (scheduledAutoCheckKey === req.key && autoCheckTimer !== null) {
      return;
    }
    cancelAutoCheckTimer();
    scheduledAutoCheckKey = req.key;
    const targetKey = req.key;
    autoCheckTimer = setTimeout(() => {
      autoCheckTimer = null;
      scheduledAutoCheckKey = null;
      if (disposed || checkMode !== 'auto') return;
      const liveStatus = front.status.get();
      if (liveStatus.link !== 'online') return;
      if (deferCheckWhileRunning && isRunBusyForDraft(liveStatus.run)) return;
      const latest = buildSnapshot();
      if (latest.checkRequest?.key !== targetKey) return;
      if (latest.check.matchesCurrent || checkInFlightKey === targetKey) return;
      void runCheckInternal({ fresh: false, auto: true }).catch(() => undefined);
    }, checkDelayMs);
  };

  const fetchScenariosFor = (file: string): Promise<readonly ScenarioFile[]> => {
    const seq = ++scenariosSeq;
    const prevAc = scenariosAbort;
    const ac = new AbortController();
    scenariosAbort = ac;
    scenariosState = Object.freeze({
      status: 'loading',
      file,
      items: Object.freeze([]),
      truncated: false,
      error: null,
    });
    prevAc?.abort(new ActionError('aborted', 'scenario reload was superseded', 'refused'));

    return front.low.scenarios(file, { signal: ac.signal }).then(
      (list) => {
        if (disposed) {
          throw new ActionError('closed', 'the launch draft was disposed', 'refused');
        }
        if (seq !== scenariosSeq || lastObservedConfirmedFile !== file) {
          throw new ActionError(
            'draft-changed',
            'configuration file changed while loading scenarios',
            'refused',
          );
        }
        scenariosAbort = null;
        const items = Object.freeze([...list.scenarios]);
        scenariosState = Object.freeze({
          status: 'loaded',
          file,
          items,
          truncated: list.truncated,
          error: null,
        });
        const snap = commit();
        maybeScheduleAutoCheck(snap);
        return items;
      },
      (error: unknown) => {
        if (disposed) {
          throw new ActionError('closed', 'the launch draft was disposed', 'refused');
        }
        if (seq !== scenariosSeq || lastObservedConfirmedFile !== file) {
          throw new ActionError(
            'draft-changed',
            'configuration file changed while loading scenarios',
            'refused',
          );
        }
        scenariosAbort = null;
        const err = actionError(error);
        scenariosState = Object.freeze({
          status: 'error',
          file,
          items: Object.freeze([]),
          truncated: false,
          error: err,
        });
        const snap = commit();
        maybeScheduleAutoCheck(snap);
        throw err;
      },
    );
  };

  const syncConfirmedFileAndCommit = (forceClearCheck = false): LaunchDraftSnapshot => {
    const pre = buildSnapshot();
    const nextFile = pre.file;
    const confirmedChanged = nextFile !== lastObservedConfirmedFile;

    if (confirmedChanged || forceClearCheck) {
      clearCheckForFileChange();
    }

    if (confirmedChanged) {
      lastObservedConfirmedFile = nextFile;
      if (nextFile !== null) {
        if (loadScenarios === 'auto') {
          // Start scenarios fetch synchronously so scenariosState transitions to 'loading' before commit.
          void fetchScenariosFor(nextFile).catch(() => undefined);
        } else {
          abortInFlightScenarios(
            new ActionError('draft-changed', 'configuration file changed', 'refused'),
          );
          scenariosState = IDLE_SCENARIOS;
        }
      } else {
        abortInFlightScenarios(
          new ActionError('draft-changed', 'configuration file cleared', 'refused'),
        );
        scenariosState = IDLE_SCENARIOS;
      }
    }

    const snap = commit();
    maybeScheduleAutoCheck(snap);
    return snap;
  };

  const reloadConfigsInternal = (): Promise<readonly string[]> => {
    if (disposed) {
      return Promise.reject(new ActionError('closed', 'the launch draft was disposed', 'refused'));
    }
    if (mode === 'fixed') {
      return Promise.resolve(Object.freeze([]));
    }
    const seq = ++configsSeq;
    const prevAc = configsAbort;
    const ac = new AbortController();
    configsAbort = ac;
    configsState = Object.freeze({
      status: 'loading',
      files: configsState.files,
      truncated: configsState.truncated,
      error: null,
    });
    prevAc?.abort(new ActionError('aborted', 'config reload was superseded', 'refused'));
    commit();

    return front.configs({ signal: ac.signal }).then(
      (list) => {
        if (disposed) {
          throw new ActionError('closed', 'the launch draft was disposed', 'refused');
        }
        if (seq !== configsSeq) {
          throw new ActionError('aborted', 'config reload was superseded', 'refused');
        }
        configsAbort = null;
        const simFiles = Object.freeze(
          list.files.filter((entry) => entry.simulation).map((entry) => entry.path),
        );
        configsState = Object.freeze({
          status: 'loaded',
          files: simFiles,
          truncated: list.truncated,
          error: null,
        });

        if (
          mode === 'selector' &&
          initialFilePolicy === 'default' &&
          !initialDefaultApplied &&
          coreState.selection.file.kind === 'unset'
        ) {
          initialDefaultApplied = true;
          const resolved = resolveDefaultFileSelection(configsState, currentStatusFile());
          if (resolved !== null && resolved.selection.kind === 'explicit') {
            coreState = Object.freeze({
              ...coreState,
              selection: Object.freeze({
                ...coreState.selection,
                file: resolved.selection,
              }),
            });
          }
        }

        syncConfirmedFileAndCommit(false);
        return simFiles;
      },
      (error: unknown) => {
        if (disposed) {
          throw new ActionError('closed', 'the launch draft was disposed', 'refused');
        }
        if (seq !== configsSeq) {
          throw new ActionError('aborted', 'config reload was superseded', 'refused');
        }
        configsAbort = null;
        const err = actionError(error);
        configsState = Object.freeze({
          status: 'error',
          files: Object.freeze([]),
          truncated: false,
          error: err,
        });
        syncConfirmedFileAndCommit(false);
        throw err;
      },
    );
  };

  const applyAction = (action: LaunchDraftAction): boolean => {
    if (disposed) return false;
    const context =
      checkResult !== null && checkResultScenario === coreState.selection.scenario
        ? { checkScenario: checkResult.scenario }
        : undefined;
    const reduced = reduceLaunchDraft(coreState, action, context);
    if (!reduced.changed) return false;

    coreState = reduced.state;
    revision += 1;

    // Abort in-flight checks and pre-send waits BEFORE committing and notifying public listeners.
    notifyInternalAbort('draft-changed');
    cancelAutoCheckTimer();
    if (reduced.fileChanged) {
      clearCheckForFileChange();
    } else if (checkInFlightKey !== null) {
      abortInFlightCheck(
        new ActionError('draft-changed', 'launch draft changed during check', 'refused'),
      );
    }

    // Clear stale error on draft edit so the new draft can check cleanly.
    checkError = null;
    checkErrorKey = null;

    syncConfirmedFileAndCommit(reduced.fileChanged);
    return true;
  };

  const onExternalUpdate = (): void => {
    if (disposed) return;
    const nextLink = front.status.get().link;
    if (lastObservedLink !== 'online' && nextLink === 'online') {
      // Link came back online: clear transient check errors so auto-check can proceed.
      checkError = null;
      checkErrorKey = null;
    }
    lastObservedLink = nextLink;
    syncConfirmedFileAndCommit(false);
  };

  const unsubs: (() => void)[] = [
    front.status.subscribe(onExternalUpdate),
    front.controls.subscribe(onExternalUpdate),
    front.low.app.subscribe(onExternalUpdate),
    front.low.limits.subscribe(onExternalUpdate),
  ];
  if (preferredSpeedSource) {
    unsubs.push(
      preferredSpeedSource.subscribe(() => {
        if (disposed) return;
        const prev = snapshotWritable.get();
        const beforeKey = prev.checkRequest?.key ?? null;
        const beforeRefusal = prev.startRefusal?.code ?? null;
        const nextSnap = buildSnapshot();
        const afterKey = nextSnap.checkRequest?.key ?? null;
        const afterRefusal = nextSnap.startRefusal?.code ?? null;
        if (beforeKey !== afterKey || beforeRefusal !== afterRefusal) {
          revision += 1;
          notifyInternalAbort('draft-changed');
          cancelAutoCheckTimer();
          if (checkInFlightKey !== null && checkInFlightKey !== afterKey) {
            abortInFlightCheck(
              new ActionError('draft-changed', 'preferred speed changed during check', 'refused'),
            );
          }
          checkError = null;
          checkErrorKey = null;
        }
        const committed = commit();
        maybeScheduleAutoCheck(committed);
      }),
    );
  }

  // Initial load according to mode (fixed & server-default do 0 GET /api/configs)
  if (mode === 'selector') {
    void reloadConfigsInternal().catch(() => undefined);
  } else {
    syncConfirmedFileAndCommit(false);
  }

  const waitUntilMonitorCleared = (
    timeoutMs: number,
    preSendSignal: AbortSignal,
  ): Promise<{
    readonly cleared: boolean;
    readonly startOk: boolean;
    readonly reason: Reason | null;
  }> => {
    const initial = front.controls.get().start;
    if (!isMonitorBlockReason(initial.reason)) {
      return Promise.resolve({
        cleared: true,
        startOk: initial.ok,
        reason: initial.reason,
      });
    }
    return new Promise((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unsub: (() => void) | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        const stop = unsub;
        unsub = null;
        stop?.();
        try {
          preSendSignal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore cleanup errors.
        }
      };

      const finish = (result: {
        readonly cleared: boolean;
        readonly startOk: boolean;
        readonly reason: Reason | null;
      }) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(result);
      };

      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(abortedReason(preSendSignal, 'start was aborted before it was sent'));
      };

      if (preSendSignal.aborted) {
        onAbort();
        return;
      }

      preSendSignal.addEventListener('abort', onAbort, { once: true });
      unsub = front.controls.subscribe((ctrl) => {
        if (!isMonitorBlockReason(ctrl.start.reason)) {
          finish({ cleared: true, startOk: ctrl.start.ok, reason: ctrl.start.reason });
        }
      });

      // Re-check synchronously after subscribing in case controls updated before subscribe.
      const afterSub = front.controls.get().start;
      if (!done && !isMonitorBlockReason(afterSub.reason)) {
        finish({ cleared: true, startOk: afterSub.ok, reason: afterSub.reason });
        return;
      }

      timer = setTimeout(() => {
        const current = front.controls.get().start;
        finish({
          cleared: !isMonitorBlockReason(current.reason),
          startOk: current.ok,
          reason: current.reason,
        });
      }, timeoutMs);
    });
  };

  const dispatchFrontStart = (
    req: CanonicalStartRequest,
    startOptions?: LaunchDraftStartOptions,
  ): Promise<RunHandle> => {
    const forward: RunStartOptions = {
      file: req.file,
      ...(req.parameters && req.parameters.length > 0 ? { parameters: req.parameters } : {}),
      ...(startOptions?.waitUntil !== undefined ? { waitUntil: startOptions.waitUntil } : {}),
      ...(startOptions?.signal !== undefined ? { signal: startOptions.signal } : {}),
      ...(startOptions?.timeoutMs !== undefined ? { timeoutMs: startOptions.timeoutMs } : {}),
    };
    return front.run.start(req.intent, forward);
  };

  const readonlySnap = snapshotWritable.readonly();

  return {
    get: readonlySnap.get,
    subscribe: readonlySnap.subscribe,

    setFile: (file: string): void => {
      if (disposed || mode === 'fixed') return;
      applyAction({ type: 'set-file', file });
    },

    clearFile: (): void => {
      if (disposed || mode === 'fixed') return;
      applyAction({ type: 'clear-file' });
    },

    resetToDefault: (): boolean => {
      if (disposed || mode !== 'selector') return false;
      const resolved = resolveDefaultFileSelection(configsState, currentStatusFile());
      if (resolved === null || resolved.selection.kind !== 'explicit') return false;
      applyAction({ type: 'set-file', file: resolved.selection.file });
      return resolved.confirmed;
    },

    reloadConfigs: (): Promise<readonly string[]> => reloadConfigsInternal(),

    enableSelectorMode: (enableOptions?: {
      readonly initialFilePolicy?: 'none' | 'default' | undefined;
    }): void => {
      if (disposed || mode !== 'server-default') return;
      mode = 'selector';
      if (enableOptions?.initialFilePolicy !== undefined) {
        initialFilePolicy = enableOptions.initialFilePolicy;
      }
      initialDefaultApplied = false;
      void reloadConfigsInternal().catch(() => undefined);
    },

    update: (patch: LaunchDraftPatch): void => {
      applyAction({ type: 'update', patch });
    },

    setFreeRun: (enabled: boolean): void => {
      applyAction({ type: 'set-free-run', enabled });
    },

    setConnect: (network: string, target: string | 'none'): void => {
      applyAction({ type: 'set-connect', network, target });
    },

    stageParameters: (writes: StagedParameterInput): void => {
      applyAction({ type: 'stage-parameters', writes });
    },

    clearStagedParameters: (targets?: readonly (string | VariableRef)[]): void => {
      applyAction({ type: 'clear-staged-parameters', targets });
    },

    setValidation: (validation: LaunchDraftValidation): void => {
      applyAction({ type: 'set-validation', validation });
    },

    reset: (): void => {
      if (disposed) return;
      const keepFile =
        mode === 'fixed' && fixedFile !== null
          ? Object.freeze({ kind: 'explicit', file: fixedFile } as const)
          : mode === 'server-default'
            ? Object.freeze({ kind: 'unset' } as const)
            : Object.freeze({ kind: 'cleared' } as const);
      applyAction({ type: 'reset', keepFile });
    },

    reloadScenarios: (): Promise<readonly ScenarioFile[]> => {
      if (disposed) {
        return Promise.reject(
          new ActionError('closed', 'the launch draft was disposed', 'refused'),
        );
      }
      const snap = buildSnapshot();
      if (snap.file === null) {
        const refusal = snap.startRefusal ?? {
          code: 'file-unselected',
          message: 'select a configuration file before loading scenarios',
        };
        return Promise.reject(new ActionError(refusal.code, refusal.message, 'refused'));
      }
      lastObservedConfirmedFile = snap.file;
      const promise = fetchScenariosFor(snap.file);
      commit();
      return promise;
    },

    check: (checkOptions?: {
      readonly fresh?: boolean | undefined;
      readonly signal?: AbortSignalLike | undefined;
    }): Promise<CheckResult> =>
      runCheckInternal({
        fresh: checkOptions?.fresh === true,
        auto: false,
        signal: checkOptions?.signal,
      }),

    start: (startOptions?: LaunchDraftStartOptions): Promise<RunHandle> => {
      if (disposed) {
        return Promise.reject(
          new ActionError('closed', 'the launch draft was disposed', 'refused'),
        );
      }
      if (preStartInFlight) {
        return Promise.reject(
          new ActionError('busy', 'a launch start is already in progress on this draft', 'refused'),
        );
      }
      if (startOptions?.signal?.aborted) {
        return Promise.reject(
          abortedReason(startOptions.signal, 'start was aborted before it was sent'),
        );
      }

      const snap = buildSnapshot();
      if (snap.startRefusal !== null || snap.startRequest === null) {
        const refusal = snap.startRefusal ?? {
          code: 'file-unselected',
          message: 'select a configuration file before starting',
        };
        return Promise.reject(new ActionError(refusal.code, refusal.message, 'refused'));
      }
      const checkGateError = validateCheckGate(snap, startOptions?.requirePassingCheck);
      if (checkGateError !== null) {
        return Promise.reject(checkGateError);
      }
      const startCtrl = front.controls.get().start;
      if (!startCtrl.ok) {
        return Promise.reject(
          new ActionError(
            startCtrl.reason?.code ?? 'refused',
            startCtrl.reason?.message ?? 'start is not available right now',
            'refused',
          ),
        );
      }

      // Post-send boundary: once front.run.start() is dispatched, subsequent draft edits or dispose()
      // MUST NOT abort this start into outcome: 'unknown'. Only caller's own signal is forwarded.
      return dispatchFrontStart(snap.startRequest, startOptions);
    },

    disconnectMonitorAndStart: async (
      disconnectOptions?: LaunchDraftDisconnectStartOptions,
    ): Promise<RunHandle> => {
      if (disposed) {
        throw new ActionError('closed', 'the launch draft was disposed', 'refused');
      }
      if (preStartInFlight) {
        throw new ActionError(
          'busy',
          'a launch start is already in progress on this draft',
          'refused',
        );
      }
      if (disconnectOptions?.signal?.aborted) {
        throw abortedReason(disconnectOptions.signal, 'start was aborted before it was sent');
      }
      const monitorTimeoutMs = disconnectOptions?.monitorTimeoutMs ?? DEFAULT_MONITOR_TIMEOUT_MS;
      if (!Number.isFinite(monitorTimeoutMs) || monitorTimeoutMs <= 0) {
        throw new ActionError(
          'invalid-argument',
          'options.monitorTimeoutMs must be a finite number > 0',
          'refused',
        );
      }

      const initialSnap = buildSnapshot();
      if (initialSnap.startRefusal !== null || initialSnap.startRequest === null) {
        const refusal = initialSnap.startRefusal ?? {
          code: 'file-unselected',
          message: 'select a configuration file before starting',
        };
        throw new ActionError(refusal.code, refusal.message, 'refused');
      }
      const initialCheckGate = validateCheckGate(
        initialSnap,
        disconnectOptions?.requirePassingCheck,
      );
      if (initialCheckGate !== null) {
        throw initialCheckGate;
      }
      const initialCtrl = front.controls.get().start;
      if (!initialCtrl.ok && !isMonitorBlockReason(initialCtrl.reason)) {
        throw new ActionError(
          initialCtrl.reason?.code ?? 'refused',
          initialCtrl.reason?.message ?? 'start is not available right now',
          'refused',
        );
      }

      const entryRevision = revision;
      preStartInFlight = true;
      disconnectingMonitor = true;
      commit();

      const preSendAc = new AbortController();
      let preSendAbortError: ActionError | null = null;

      const onDraftAbort = (cause: 'draft-changed' | 'closed') => {
        if (preSendAbortError !== null) return;
        preSendAbortError = new ActionError(
          cause,
          cause === 'closed'
            ? 'the launch draft was disposed before start was sent'
            : 'launch draft changed before start was sent',
          'refused',
        );
        preSendAc.abort(preSendAbortError);
      };
      const onCallerAbort = () => {
        if (preSendAbortError !== null) return;
        preSendAbortError = abortedReason(
          disconnectOptions?.signal,
          'start was aborted before it was sent',
        );
        preSendAc.abort(preSendAbortError);
      };

      mutationListeners.add(onDraftAbort);
      disconnectOptions?.signal?.addEventListener('abort', onCallerAbort, { once: true });

      const detachPreSendListeners = () => {
        mutationListeners.delete(onDraftAbort);
        if (disconnectOptions?.signal) {
          try {
            disconnectOptions.signal.removeEventListener('abort', onCallerAbort);
          } catch {
            // Ignore cleanup errors.
          }
        }
      };

      const racePreSend = <T>(promise: Promise<T>): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          if (preSendAc.signal.aborted) {
            reject(
              preSendAbortError ??
                abortedReason(preSendAc.signal, 'start was aborted before it was sent'),
            );
            return;
          }
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            reject(
              preSendAbortError ??
                abortedReason(preSendAc.signal, 'start was aborted before it was sent'),
            );
          };
          preSendAc.signal.addEventListener('abort', onAbort, { once: true });
          promise.then(
            (value) => {
              if (settled) return;
              settled = true;
              try {
                preSendAc.signal.removeEventListener('abort', onAbort);
              } catch {
                // Ignore cleanup errors.
              }
              resolve(value);
            },
            (err) => {
              if (settled) return;
              settled = true;
              try {
                preSendAc.signal.removeEventListener('abort', onAbort);
              } catch {
                // Ignore cleanup errors.
              }
              reject(err);
            },
          );
        });

      try {
        // Pre-send Phase A: stop external CAN monitor
        await racePreSend(front.stopCanMonitor());

        // Pre-send Phase B: wait for server controls to clear the monitor block
        const waitResult = await waitUntilMonitorCleared(monitorTimeoutMs, preSendAc.signal);

        if (preSendAbortError !== null) throw preSendAbortError;
        if (disposed) {
          throw new ActionError(
            'closed',
            'the launch draft was disposed before start was sent',
            'refused',
          );
        }
        if (revision !== entryRevision) {
          throw new ActionError(
            'draft-changed',
            'launch draft changed before start was sent',
            'refused',
          );
        }
        if (disconnectOptions?.signal?.aborted) {
          throw abortedReason(disconnectOptions.signal, 'start was aborted before it was sent');
        }
        if (!waitResult.cleared) {
          throw new ActionError(
            'can-monitor-active',
            'external CAN monitor did not disconnect in time',
            'refused',
          );
        }

        const finalSnap = buildSnapshot();
        if (finalSnap.startRefusal !== null || finalSnap.startRequest === null) {
          const refusal = finalSnap.startRefusal ?? {
            code: 'file-unselected',
            message: 'select a configuration file before starting',
          };
          throw new ActionError(refusal.code, refusal.message, 'refused');
        }
        const finalCheckGate = validateCheckGate(finalSnap, disconnectOptions?.requirePassingCheck);
        if (finalCheckGate !== null) {
          throw finalCheckGate;
        }
        const finalCtrl = front.controls.get().start;
        if (!finalCtrl.ok) {
          throw new ActionError(
            finalCtrl.reason?.code ?? 'refused',
            finalCtrl.reason?.message ?? 'start is not available after disconnecting monitor',
            'refused',
          );
        }

        // Transition to Post-send phase: detach draft-mutation abort listeners, commit state before dispatch,
        // dispatch front.run.start(), then notify subscribers so re-entrant edits inside listeners are post-send.
        detachPreSendListeners();
        preStartInFlight = false;
        disconnectingMonitor = false;
        const notifyCleared = snapshotWritable.setDeferred(buildSnapshot());
        const startPromise = dispatchFrontStart(finalSnap.startRequest, disconnectOptions);
        notifyCleared();
        return startPromise;
      } finally {
        detachPreSendListeners();
        if (preStartInFlight || disconnectingMonitor) {
          preStartInFlight = false;
          disconnectingMonitor = false;
          if (!disposed) commit();
        }
      }
    },

    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      cancelAutoCheckTimer();
      notifyInternalAbort('closed');
      mutationListeners.clear();

      configsSeq += 1;
      const cAc = configsAbort;
      configsAbort = null;
      cAc?.abort(new ActionError('closed', 'the launch draft was disposed', 'refused'));

      abortInFlightScenarios(new ActionError('closed', 'the launch draft was disposed', 'refused'));
      abortInFlightCheck(new ActionError('closed', 'the launch draft was disposed', 'refused'));

      preStartInFlight = false;
      disconnectingMonitor = false;

      for (const unsub of unsubs.splice(0, unsubs.length)) {
        unsub();
      }
      commit();
    },
  };
}
