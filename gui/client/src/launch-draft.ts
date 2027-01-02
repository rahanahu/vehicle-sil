import { clientPartsOf } from './client';
import { getLowClient } from './front-low';
import { isAbortSignalLike } from './variables';
import { isRunBusy } from './front-staged';
// Stateful, DOM-independent launch draft coordinator (`createLaunchDraft`).
// Owns config/scenario list loading, revision-guarded async checks, running-edit deferred checks,
// and pre-send vs post-send abort-safe start / disconnectMonitorAndStart orchestration.
import { parseXlTargetValue } from './front-outside';
import type { ConnectSelection } from './protocol/connect';
import { readCheckResult } from './protocol/launcher';
import { ProtocolError } from './protocol/read';
import { bindLaunchOwner, launchStartGuard, type LaunchStartGuard } from './launch-owner';
import { actionError } from './front-actions';
import { until } from './front-wait';
import {
  ActionError,
  readStartPaused,
  type AbortSignalLike,
  type Front,
  type Intent,
  type Reason,
  type RunHandle,
  type RunStartOptions,
  type StagedParameterInput,
} from './front-types';
import {
  buildCanonicalLaunchRequest,
  DEFAULT_LAUNCH_DRAFT_SELECTION,
  createInitialLaunchDraftState,
  launchSpeedRefusal,
  reduceLaunchDraft,
  resolveEffectiveTimeLock,
  resolveDefaultFileSelection,
  type CanonicalCheckRequest,
  type CanonicalLaunchBuildContext,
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
  type SetConnectOptions,
  type SpeedLimitsInfo,
} from './launch-draft-rules';
import type { AppInfo, CheckResult, ScenarioFile } from './protocol-public';
import { createRunInputLifetime } from './run-input-lifetime';
import { sameRunTarget } from './session';
import type { RunTarget } from './run-target';
import { isRunActive } from './session-state';
import { type ErrorSink, type Readable, Writable, rethrowLater, shallowEqual } from './values';
import type { VariableRef } from './variable-data-types';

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
  /** Whether the operation panel may edit launch conditions other than start-paused. */
  readonly canEdit: boolean;
  readonly canStart: boolean;
  readonly launchPhase: 'idle' | 'starting' | 'resetting' | 'disconnecting';
  readonly disposed: boolean;
}

interface LaunchPlanInputs extends Omit<CanonicalLaunchBuildContext, 'speedLimits'> {
  readonly limits: AppInfo['limits'];
}

interface LaunchDraftProjection {
  readonly snapshot: LaunchDraftSnapshot;
  readonly state: LaunchDraftCoreState;
  readonly inputs: LaunchPlanInputs;
}

/** Options accepted by `createLaunchDraft()`. */
export interface LaunchDraftOptions {
  readonly mode?: LaunchFileMode | undefined;
  /** Required non-empty path when `mode === 'fixed'`. */
  readonly file?: string | undefined;
  /**
   * `'none'` (default): stay unselected until explicit `setFile()` or `resetToDefault()`.
   * `'default'`: select once when configs load. If the first sync is still pending, its session
   * file supersedes the provisional default unless the draft was edited.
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
  /** Apply only to this start. Does not edit the draft or its preferred speed. */
  readonly override?: Intent | undefined;
  readonly requirePassingCheck?: boolean | undefined;
}

/** Options for `LaunchDraft.resetRun()`. */
export type LaunchDraftResetOptions = Omit<RunStartOptions, 'file' | 'parameters'> & {
  /** Explicit pause setting when a host overrides the draft checkbox. */
  readonly start_paused?: boolean | undefined;
};

/** Options for `LaunchDraft.disconnectMonitorAndStart()`. */
export interface LaunchDraftDisconnectStartOptions extends Omit<
  LaunchDraftStartOptions,
  'override'
> {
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
  setConnect(network: string, target: ConnectSelection, options?: SetConnectOptions): void;
  /** Rejects the whole edit if the selected file identifies a non-parameter. */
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
  /** Evaluate the same conditions as start without sending or committing the override. */
  previewStart(override?: Intent | null): LaunchDraftSnapshot;
  start(options?: LaunchDraftStartOptions): Promise<RunHandle>;
  /** Validate and restart the specified current or most recently ended run. */
  resetRun(target: RunTarget, options?: LaunchDraftResetOptions): Promise<RunHandle>;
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

// A missing key inherits the draft. An explicitly cleared key uses its
// default. File, staged parameters and Free-Run always belong to the draft.
const overrideKeys = Object.keys(DEFAULT_LAUNCH_DRAFT_SELECTION).filter(
  (key) => key !== 'file' && key !== 'parameters' && key !== 'freeRun' && key !== 'expect_xl',
) as (keyof Intent & keyof LaunchDraftPatch)[];

function startPatch(intent: Intent): LaunchDraftPatch {
  const patch: Record<string, unknown> = {};
  for (const key of overrideKeys) {
    if (!(key in intent)) continue;
    const value = intent[key];
    patch[key] =
      key === 'start_paused' && value === null
        ? null
        : (value ?? DEFAULT_LAUNCH_DRAFT_SELECTION[key]);
  }
  return patch as LaunchDraftPatch;
}

/** Creates an independent `LaunchDraft` instance bound to `front` (never closes `front` on `dispose()`). */
export function createLaunchDraft(front: Front, options?: LaunchDraftOptions): LaunchDraft {
  const low = getLowClient(front);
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

  let initialFilePolicy: 'none' | 'default' | 'first-online' = options?.initialFilePolicy ?? 'none';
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
  const lifetime = createRunInputLifetime(low);

  const initial = options?.initial;
  let coreState: LaunchDraftCoreState = createInitialLaunchDraftState(initial, fixedFile);
  const untouched = initial ? null : coreState;
  let revision = 0;
  let disposed = false;

  let configsState: ConfigsListState = IDLE_CONFIGS;
  let configsAbort: AbortController | null = null;

  let scenariosState: ScenariosListState = IDLE_SCENARIOS;
  let scenariosAbort: AbortController | null = null;

  let checkResult: CheckResult | null = null;
  let checkResultKey: string | null = null;
  let checkResultScenario: string | null = null;
  let lastCheckedConnect: Readonly<Record<string, ConnectSelection>> = {};
  let checkError: ActionError | null = null;
  let checkErrorKey: string | null = null;
  // The controller already identifies a request across every async boundary.
  let checking: { key: string; auto: boolean; ac: AbortController } | null = null;
  const abortedCheckCounts = new Map<string, number>();

  let scheduled: { key: string; timer: ReturnType<typeof setTimeout> } | null = null;

  // A single draft owns at most one launch. Only a monitor handoff needs
  // its own identity: releasing its listeners can synchronously start another.
  let launch: 'idle' | 'starting' | 'resetting' | AbortController = 'idle';

  // Internal synchronous listeners for pre-send abort on draft mutation or dispose
  const mutationListeners = new Set<(cause: 'draft-changed' | 'closed') => void>();

  let lastObservedConfirmedFile: string | null = null;
  let lastServerDefaultFile: string | null = null;
  let priorServerDefaultFile: string | null = null;
  let lastObservedLink = front.status.get().link;

  const notifyInternalAbort = (cause: 'draft-changed' | 'closed'): void => {
    for (const fn of [...mutationListeners]) {
      fn(cause);
    }
  };

  const cancelAutoCheckTimer = (): void => {
    if (scheduled) clearTimeout(scheduled.timer);
    scheduled = null;
  };

  const abortInFlightCheck = (reason: ActionError): void => {
    const ac = checking?.ac;
    checking = null;
    ac?.abort(reason);
  };

  const abortInFlightScenarios = (reason: ActionError): void => {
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

  const speedLimitsOf = (lowLimits: AppInfo['limits']): SpeedLimitsInfo => {
    return {
      min: lowLimits.speed_min,
      max: lowLimits.speed_max,
      defaultSpeed: lowLimits.speed_default,
      fastest: lowLimits.speed_min !== lowLimits.speed_max,
    };
  };

  const currentStatusFile = (): string | null => {
    const raw = front.status.get().file ?? low.app.get()?.initial_file ?? null;
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  };

  const stagingCheck = (): CheckResult | null => {
    const file = currentSnapshot().file;
    if (!file) return null;
    const session = low.session.session.get();
    const check = checkResult ?? (session?.file === file ? session.check : null);
    if ((check?.variant ?? null) !== coreState.selection.variant) return null;
    return check?.file && check.file !== file ? null : check;
  };

  const reduce = (action: LaunchDraftAction) =>
    reduceLaunchDraft(coreState, action, {
      checkScenario:
        checkResultScenario === coreState.selection.scenario ? checkResult?.scenario : undefined,
      checkParticipants:
        action.type === 'stage-parameters' ? stagingCheck()?.participants : undefined,
    });

  const readPreferredSpeed = () => preferredSpeedSource?.get() ?? null;
  let publishedSpeed = readPreferredSpeed();

  const startSelection = (override?: Intent | null) => {
    const state = override
      ? reduce({ type: 'update', patch: startPatch(override) }).state
      : coreState;
    const speed = override && 'speed' in override ? (override.speed ?? null) : undefined;
    return { state, speed };
  };

  const canStartWith = (
    plan: Pick<LaunchDraftSnapshot, 'startRequest' | 'startRefusal'>,
    startOk: boolean,
  ): boolean =>
    !disposed &&
    launch === 'idle' &&
    plan.startRequest !== null &&
    plan.startRefusal === null &&
    startOk;

  const checkResultFor = (key: string | null): CheckResult | null =>
    key !== null && checkResultKey === key && checkError === null ? checkResult : null;

  const validateCheckGate = (
    key: string,
    requirePassingCheck: boolean | undefined,
  ): ActionError | null => {
    if (!requirePassingCheck) return null;
    const result = checking?.key === key ? null : checkResultFor(key);
    if (result === null) {
      return new ActionError(
        'check-stale',
        'configuration check is not up to date for the current launch draft',
        'refused',
      );
    }
    if (result.result !== 'passed') {
      return new ActionError(
        'check-failed',
        'configuration check did not pass for the current launch draft',
        'refused',
        result.findings,
      );
    }
    return null;
  };

  const planInputs = (
    preferredSpeed: DraftSpeed | null,
    statusFile: string | null,
    limits: AppInfo['limits'],
  ): LaunchPlanInputs => ({
    mode,
    fixedFile,
    configs: configsState,
    scenarios: scenariosState,
    statusFile,
    preferredSpeed,
    limits,
    checkResult,
    checkResultScenario,
    lastCheckedConnect,
  });

  const planLaunch = (state: LaunchDraftCoreState, { limits, ...inputs }: LaunchPlanInputs) =>
    buildCanonicalLaunchRequest(state, { ...inputs, speedLimits: speedLimitsOf(limits) });

  const buildProjection = (
    preferredSpeed = publishedSpeed,
    state = coreState,
  ): LaunchDraftProjection => {
    // Always read front.status and front.controls fresh together inside one recompute.
    const status = front.status.get();
    const controls = front.controls.get();
    const statusFile = status.file ?? low.app.get()?.initial_file ?? null;
    const inputs = planInputs(preferredSpeed, statusFile, low.limits.get());
    const built = planLaunch(state, inputs);

    const reqKey = built.checkRequest?.key ?? null;
    const matchesCurrent = checkResultFor(reqKey) !== null;

    let checkStatus: DraftCheckStatus;
    let checkReason: Reason | null = null;
    let visibleError: ActionError | null = null;

    if (reqKey === null) {
      checkStatus = 'idle';
    } else if (checking?.key === reqKey) {
      checkStatus = 'loading';
    } else if (matchesCurrent) {
      checkStatus = 'ready';
    } else if (checkError !== null && checkErrorKey === reqKey) {
      checkStatus = 'error';
      visibleError = checkError;
    } else if (checkMode === 'auto' && deferCheckWhileRunning && isRunBusy(status.run)) {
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

    const snapshot = Object.freeze({
      revision,
      mode,
      checkMode,
      selection: state.selection,
      validation: state.validation,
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
      canEdit: !disposed && !isRunBusy(status.run),
      canStart: canStartWith(built, controls.start.ok),
      launchPhase: typeof launch === 'object' ? 'disconnecting' : launch,
      disposed,
    });
    return { snapshot, state, inputs };
  };

  const buildSnapshot = (...args: Parameters<typeof buildProjection>) =>
    buildProjection(...args).snapshot;
  const snapshotWritable = new Writable(buildProjection(), Object.is, onError);
  const currentSnapshot = () => snapshotWritable.get().snapshot;

  const commit = (): LaunchDraftSnapshot => {
    const next = buildProjection();
    snapshotWritable.set(next);
    return next.snapshot;
  };

  const refusedTargetCheck = (error: ActionError, file: string): CheckResult | null => {
    if (error.code !== 'target-not-listed' || typeof error.detail !== 'object' || !error.detail) {
      return null;
    }
    const detail = error.detail as { check?: unknown };
    if (!Object.hasOwn(detail, 'check')) return null;
    try {
      const result = readCheckResult(detail.check, 'error.detail.check');
      return result.file === file ? result : null;
    } catch (error) {
      if (error instanceof ProtocolError) return null;
      throw error;
    }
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

    ensureServerDefaultSynced();
    if (disposed) {
      return Promise.reject(new ActionError('closed', 'the launch draft was disposed', 'refused'));
    }
    if (opts.signal?.aborted) {
      return Promise.reject(abortedReason(opts.signal, 'the check was aborted before it was sent'));
    }

    const snap = buildSnapshot();
    if (snap.scenario !== null && snap.validation.paramInvalid) {
      return Promise.reject(
        new ActionError(
          'invalid-scenario-param',
          'one or more scenario parameter values are invalid',
          'refused',
        ),
      );
    }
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

    const prevAc = checking?.ac;
    const ac = new AbortController();
    checking = { key: req.key, auto: opts.auto, ac };
    checkError = null;
    checkErrorKey = null;
    prevAc?.abort(new ActionError('aborted', 'check was superseded by a newer check', 'refused'));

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
        if (checking?.ac === ac) {
          checking = null;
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

      // Register abort listeners BEFORE commit() so synchronous re-entry inside subscribers is caught.
      opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
      mutationListeners.add(onDraftAbort);

      // Commit loading state before dispatching HTTP
      commit();

      // Re-check all guards after synchronous subscriber notifications in commit() before sending HTTP.
      if (settled) return;
      if (disposed || draftAbortCause === 'closed') {
        rejectImmediate(new ActionError('closed', 'the launch draft was disposed', 'refused'));
        return;
      }
      if (callerAborted || opts.signal?.aborted) {
        if (checking?.ac === ac) {
          checking = null;
          commit();
        }
        rejectImmediate(abortedReason(opts.signal, 'the check was aborted before it was sent'));
        return;
      }
      const latestSnap = currentSnapshot();
      if (latestSnap.scenario !== null && latestSnap.validation.paramInvalid) {
        if (checking?.ac === ac) {
          checking = null;
          commit();
        }
        rejectImmediate(
          new ActionError(
            'invalid-scenario-param',
            'one or more scenario parameter values are invalid',
            'refused',
          ),
        );
        return;
      }
      if (
        draftAbortCause === 'draft-changed' ||
        revision !== entryRevision ||
        latestSnap.checkRequest?.key !== req.key
      ) {
        if (checking?.ac === ac) {
          checking = null;
          commit();
        }
        rejectImmediate(
          new ActionError('draft-changed', 'launch draft changed before check was sent', 'refused'),
        );
        return;
      }
      if (checking?.ac !== ac) {
        rejectImmediate(
          new ActionError('aborted', 'check was superseded before it was sent', 'refused'),
        );
        return;
      }

      const needsFresh = opts.fresh || (abortedCheckCounts.get(req.key) ?? 0) > 0;
      const checkOptions: { file: string; signal: AbortSignal; fresh?: boolean } = {
        file: req.file,
        signal: ac.signal,
        ...(needsFresh ? { fresh: true } : {}),
      };

      let frontSettled = false;
      let markedAbortedKey = false;
      const markInFlightAborted = () => {
        if (frontSettled || markedAbortedKey) return;
        markedAbortedKey = true;
        abortedCheckCounts.set(req.key, (abortedCheckCounts.get(req.key) ?? 0) + 1);
      };
      const clearInFlightAborted = () => {
        frontSettled = true;
        try {
          ac.signal.removeEventListener('abort', markInFlightAborted);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        if (!markedAbortedKey) return;
        markedAbortedKey = false;
        const next = (abortedCheckCounts.get(req.key) ?? 1) - 1;
        if (next <= 0) abortedCheckCounts.delete(req.key);
        else abortedCheckCounts.set(req.key, next);
      };
      ac.signal.addEventListener('abort', markInFlightAborted, { once: true });

      // A late success and a late failure have the same ownership check.
      const acceptCompletion = (): boolean => {
        clearInFlightAborted();
        if (settled) return false;
        settled = true;
        cleanupListeners();
        if (disposed || draftAbortCause === 'closed') {
          reject(new ActionError('closed', 'the launch draft was disposed', 'refused'));
          return false;
        }
        if (draftAbortCause === 'draft-changed' || revision !== entryRevision) {
          reject(new ActionError('draft-changed', 'launch draft changed during check', 'refused'));
          return false;
        }
        if (callerAborted || opts.signal?.aborted) {
          if (checking?.ac === ac) {
            checking = null;
            commit();
          }
          reject(abortedReason(opts.signal, 'the check was aborted'));
          return false;
        }
        if (checking?.ac !== ac) {
          reject(new ActionError('aborted', 'check was superseded by a newer check', 'refused'));
          return false;
        }
        if (buildSnapshot().checkRequest?.key !== req.key) {
          checking = null;
          commit();
          reject(
            new ActionError(
              'draft-changed',
              'launch draft check request became invalid during check',
              'refused',
            ),
          );
          return false;
        }
        checking = null;
        return true;
      };

      front.check(req.intent, checkOptions).then(
        (result) => {
          if (!acceptCompletion()) return;
          checkResult = result;
          checkResultKey = req.key;
          checkResultScenario = reqScenario;
          lastCheckedConnect = reqConnect;
          checkError = null;
          checkErrorKey = null;
          commit();
          // If newly discovered time_lock omitted `speed`, re-schedule auto-check once to converge cleanly.
          maybeScheduleAutoCheck();
          resolve(result);
        },
        (error: unknown) => {
          if (!acceptCompletion()) return;
          const err = actionError(error);
          const report = refusedTargetCheck(err, req.file);
          if (report !== null) {
            const previousKinds = new Map(
              checkResult?.networks.map(({ name, kind }) => [name, kind]),
            );
            const changed = new Set(
              report.networks.flatMap(({ name, kind }) => {
                const previous = previousKinds.get(name);
                return name !== null && kind !== null && previous != null && previous !== kind
                  ? [name]
                  : [];
              }),
            );
            // Publish the current topology without using the refused Check to authorize Start.
            checkResult = report;
            checkResultKey = null;
            checkResultScenario = reqScenario;
            lastCheckedConnect = reqConnect;

            const retained = Object.entries(reqConnect).filter(([name]) => !changed.has(name));
            if (retained.length < Object.keys(reqConnect).length) {
              applyAction({ type: 'update', patch: { connect: Object.fromEntries(retained) } });
              // Auto mode already schedules the edited draft. An explicit Check can complete
              // with its recheck, provided no subscriber superseded it during the edit.
              if (!opts.auto && !disposed && revision === entryRevision + 1 && checking === null) {
                resolve(runCheckInternal({ ...opts, fresh: true }));
              } else {
                reject(err);
              }
              return;
            }
          }
          checkError = err;
          checkErrorKey = req.key;
          commit();
          reject(err);
        },
      );
    });
  };

  const maybeScheduleAutoCheck = (): void => {
    if (disposed || checkMode !== 'auto') {
      cancelAutoCheckTimer();
      return;
    }
    // Always read the latest committed snapshot so synchronous re-entry inside commit() never
    // lets an outer call cancel or overwrite the newer timer.
    const snap = currentSnapshot();
    const req = snap.checkRequest;
    if (req === null || (snap.scenario !== null && snap.validation.paramInvalid)) {
      cancelAutoCheckTimer();
      if (checking?.auto) {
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
    if (deferCheckWhileRunning && isRunBusy(status.run)) {
      cancelAutoCheckTimer();
      if (checking?.auto && checking?.key !== req.key) {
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
    if (checking?.key === req.key) {
      cancelAutoCheckTimer();
      return;
    }
    if (scheduled?.key === req.key) {
      return;
    }
    cancelAutoCheckTimer();
    const targetKey = req.key;
    const timer = setTimeout(() => {
      scheduled = null;
      if (disposed || checkMode !== 'auto') return;
      const liveStatus = front.status.get();
      if (liveStatus.link !== 'online') return;
      if (deferCheckWhileRunning && isRunBusy(liveStatus.run)) return;
      const latest = buildSnapshot();
      if (latest.scenario !== null && latest.validation.paramInvalid) return;
      if (latest.checkRequest?.key !== targetKey) return;
      if (latest.check.matchesCurrent || checking?.key === targetKey) return;
      void runCheckInternal({ fresh: false, auto: true }).catch(() => undefined);
    }, checkDelayMs);
    scheduled = { key: targetKey, timer };
  };

  const invalidateStaleInFlightCheck = (currentKey?: string | null): void => {
    if (checking === null) return;
    const key =
      currentKey !== undefined ? currentKey : (currentSnapshot().checkRequest?.key ?? null);
    if (key !== checking?.key) {
      abortInFlightCheck(
        new ActionError(
          'draft-changed',
          'launch draft check request changed while check was in flight',
          'refused',
        ),
      );
      notifyInternalAbort('draft-changed');
    }
  };

  const prepareScenariosFetch = (file: string): AbortController => {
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
    return ac;
  };

  const dispatchScenariosFetch = (
    file: string,
    ac: AbortController,
  ): Promise<readonly ScenarioFile[]> => {
    // Re-check after commit() so synchronous re-entry (dispose / file change / supersede) sends 0 HTTP.
    if (disposed) {
      return Promise.reject(new ActionError('closed', 'the launch draft was disposed', 'refused'));
    }
    if (scenariosAbort !== ac || lastObservedConfirmedFile !== file) {
      return Promise.reject(
        new ActionError(
          'draft-changed',
          'configuration file changed before loading scenarios',
          'refused',
        ),
      );
    }

    return low.scenarios(file, { signal: ac.signal }).then(
      (list) => {
        if (disposed) {
          throw new ActionError('closed', 'the launch draft was disposed', 'refused');
        }
        if (scenariosAbort !== ac || lastObservedConfirmedFile !== file) {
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
        invalidateStaleInFlightCheck(buildSnapshot().checkRequest?.key ?? null);
        commit();
        maybeScheduleAutoCheck();
        return items;
      },
      (error: unknown) => {
        if (disposed) {
          throw new ActionError('closed', 'the launch draft was disposed', 'refused');
        }
        if (scenariosAbort !== ac || lastObservedConfirmedFile !== file) {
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
        invalidateStaleInFlightCheck(buildSnapshot().checkRequest?.key ?? null);
        commit();
        maybeScheduleAutoCheck();
        throw err;
      },
    );
  };

  const syncConfirmedFileAndCommit = (
    forceClearCheck = false,
    beforeStartKey?: string | null,
  ): LaunchDraftSnapshot => {
    const pre = buildSnapshot();
    const nextFile = pre.file;
    const prevObservedFile = lastObservedConfirmedFile;
    const confirmedChanged = nextFile !== prevObservedFile;

    if (
      confirmedChanged &&
      mode === 'server-default' &&
      coreState.selection.file.kind === 'unset' &&
      (prevObservedFile !== null ||
        (lastServerDefaultFile !== null && nextFile !== null && nextFile !== lastServerDefaultFile))
    ) {
      const cleared = reduceLaunchDraft(coreState, { type: 'clear-file-scoped' });
      if (cleared.changed) {
        coreState = cleared.state;
        revision += 1;
      }
    }

    let abortedInternal = false;
    if (confirmedChanged || forceClearCheck) {
      if (confirmedChanged && (prevObservedFile !== null || checking !== null)) {
        abortedInternal = true;
        notifyInternalAbort('draft-changed');
      }
      clearCheckForFileChange();
    }

    let pendingScenarios: { file: string; ac: AbortController } | null = null;
    if (confirmedChanged) {
      lastObservedConfirmedFile = nextFile;
      if (
        mode === 'server-default' &&
        coreState.selection.file.kind === 'unset' &&
        nextFile !== null
      ) {
        lastServerDefaultFile = nextFile;
      }
      if (nextFile !== null) {
        if (loadScenarios === 'auto') {
          const prepared = prepareScenariosFetch(nextFile);
          pendingScenarios = { file: nextFile, ac: prepared };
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

    if (!confirmedChanged && (beforeStartKey !== undefined || checking !== null)) {
      const preCommit = buildSnapshot();
      const preCommitStartKey = preCommit.startRequest?.key ?? null;
      if (
        !abortedInternal &&
        beforeStartKey !== undefined &&
        beforeStartKey !== null &&
        preCommitStartKey !== beforeStartKey
      ) {
        notifyInternalAbort('draft-changed');
      }
      invalidateStaleInFlightCheck(preCommit.checkRequest?.key ?? null);
    }

    const snap = commit();
    if (pendingScenarios !== null) {
      void dispatchScenariosFetch(pendingScenarios.file, pendingScenarios.ac).catch(
        () => undefined,
      );
    }
    maybeScheduleAutoCheck();
    return snap;
  };

  const reloadConfigsInternal = (): Promise<readonly string[]> => {
    if (disposed) {
      return Promise.reject(new ActionError('closed', 'the launch draft was disposed', 'refused'));
    }
    if (mode === 'fixed') {
      return Promise.resolve(Object.freeze([]));
    }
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

    // Re-check after commit() so synchronous dispose() or supersede inside a subscriber sends 0 HTTP.
    if (disposed) {
      return Promise.reject(new ActionError('closed', 'the launch draft was disposed', 'refused'));
    }
    if (configsAbort !== ac) {
      return Promise.reject(
        new ActionError('aborted', 'config reload was superseded before it was sent', 'refused'),
      );
    }

    return front.configs({ signal: ac.signal }).then(
      (list) => {
        if (disposed) {
          throw new ActionError('closed', 'the launch draft was disposed', 'refused');
        }
        if (configsAbort !== ac) {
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
          coreState.selection.file.kind === 'unset'
        ) {
          const previousFile = priorServerDefaultFile ?? lastObservedConfirmedFile;
          priorServerDefaultFile = null;
          // Configs and the first session can arrive in either order. A speed notification
          // changes the request revision but is not an edit to the file or its parameters.
          initialFilePolicy =
            coreState === untouched && front.status.get().link !== 'online'
              ? 'first-online'
              : 'none';
          const resolved = resolveDefaultFileSelection(configsState, currentStatusFile());
          if (resolved !== null && resolved.selection.kind === 'explicit') {
            if (previousFile !== null && previousFile !== resolved.selection.file) {
              // File changed from prior server-default file: reset all FILE_SCOPED_FIELDS atomically.
              coreState = reduceLaunchDraft(coreState, {
                type: 'set-file',
                file: resolved.selection.file,
              }).state;
              revision += 1;
              notifyInternalAbort('draft-changed');
            } else {
              coreState = Object.freeze({
                ...coreState,
                selection: Object.freeze({
                  ...coreState.selection,
                  file: resolved.selection,
                }),
              });
            }
          }
        }

        syncConfirmedFileAndCommit(false);
        return simFiles;
      },
      (error: unknown) => {
        if (disposed) {
          throw new ActionError('closed', 'the launch draft was disposed', 'refused');
        }
        if (configsAbort !== ac) {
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

  let syncingServerDefault = false;
  const ensureServerDefaultSynced = (): void => {
    if (
      syncingServerDefault ||
      disposed ||
      mode !== 'server-default' ||
      coreState.selection.file.kind !== 'unset' ||
      currentStatusFile() === lastObservedConfirmedFile
    ) {
      return;
    }
    syncingServerDefault = true;
    try {
      syncConfirmedFileAndCommit(false);
    } finally {
      syncingServerDefault = false;
    }
  };

  const applyAction = (action: LaunchDraftAction): boolean => {
    if (disposed) return false;
    if (action.type !== 'set-file' && action.type !== 'clear-file') {
      ensureServerDefaultSynced();
      if (disposed) return false;
    }
    const reduced = reduce(action);
    if (initialFilePolicy === 'first-online' && (reduced.changed || action.type === 'set-file')) {
      initialFilePolicy = 'none';
    }
    if (!reduced.changed) return false;

    coreState = reduced.state;
    revision += 1;

    // Abort in-flight checks and pre-send waits BEFORE committing and notifying public listeners.
    notifyInternalAbort('draft-changed');
    cancelAutoCheckTimer();
    if (reduced.fileChanged) {
      priorServerDefaultFile = null;
      lastServerDefaultFile = null;
      clearCheckForFileChange();
    } else if (checking !== null) {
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
    const beforeStartKey = currentSnapshot().startRequest?.key ?? null;
    const { link: nextLink, file } = front.status.get();
    if (lastObservedLink !== 'online' && nextLink === 'online') {
      // Link came back online: clear transient check errors so auto-check can proceed.
      checkError = null;
      checkErrorKey = null;
    }
    lastObservedLink = nextLink;
    if (initialFilePolicy === 'first-online' && nextLink === 'online') {
      initialFilePolicy = 'none';
      if (file && configsState.files.includes(file) && applyAction({ type: 'set-file', file })) {
        return;
      }
    }
    syncConfirmedFileAndCommit(false, beforeStartKey);
  };

  const unsubs: (() => void)[] = [
    front.status.subscribe(onExternalUpdate),
    front.controls.subscribe(onExternalUpdate),
    low.app.subscribe(onExternalUpdate),
    low.limits.subscribe(onExternalUpdate),
  ];
  if (preferredSpeedSource) {
    unsubs.push(
      preferredSpeedSource.subscribe((speed) => {
        if (disposed) return;
        publishedSpeed = speed;
        const prev = currentSnapshot();
        const beforeKey = prev.checkRequest?.key ?? null;
        const beforeStartKey = prev.startRequest?.key ?? null;
        const beforeRefusal = prev.startRefusal?.code ?? null;
        const next = buildProjection();
        const nextSnap = next.snapshot;
        const afterKey = nextSnap.checkRequest?.key ?? null;
        const afterStartKey = nextSnap.startRequest?.key ?? null;
        const afterRefusal = nextSnap.startRefusal?.code ?? null;
        if (
          beforeKey === afterKey &&
          beforeStartKey === afterStartKey &&
          beforeRefusal === afterRefusal
        ) {
          // A button can temporarily remove the last real-time connection.
          // Its availability can change even while the base request stays locked.
          snapshotWritable.set(next);
          return;
        }
        revision += 1;
        notifyInternalAbort('draft-changed');
        cancelAutoCheckTimer();
        if (checking !== null && checking?.key !== afterKey) {
          abortInFlightCheck(
            new ActionError('draft-changed', 'preferred speed changed during check', 'refused'),
          );
        }
        checkError = null;
        checkErrorKey = null;
        commit();
        maybeScheduleAutoCheck();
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
    plan: LaunchDraftProjection,
    base: LaunchDraftProjection,
    startOptions: LaunchDraftStartOptions,
    overrideSpeed?: DraftSpeed | null,
  ): Promise<RunHandle> => {
    const forward: RunStartOptions = {
      file: req.file,
      ...(req.expect_xl && Object.keys(req.expect_xl).length > 0
        ? { expect_xl: req.expect_xl }
        : {}),
      ...(req.parameters && req.parameters.length > 0 ? { parameters: req.parameters } : {}),
      ...(startOptions.waitUntil !== undefined ? { waitUntil: startOptions.waitUntil } : {}),
      ...(startOptions.signal !== undefined ? { signal: startOptions.signal } : {}),
      ...(startOptions.timeoutMs !== undefined ? { timeoutMs: startOptions.timeoutMs } : {}),
    };
    let validatedInputs = plan.inputs;
    const guard: LaunchStartGuard = (limits, statusFile) => {
      if (disposed) {
        return new ActionError(
          'closed',
          'the launch draft was disposed before start was sent',
          'refused',
        );
      }
      if (revision !== base.snapshot.revision) {
        return new ActionError(
          'draft-changed',
          'launch draft changed before start was sent',
          'refused',
        );
      }
      // Front can notify just before POST. Compare the actual plan's inputs,
      // using the published preference and the normalized override without foreign reads.
      const preferred =
        overrideSpeed === undefined ? snapshotWritable.get().inputs.preferredSpeed : overrideSpeed;
      const inputs = planInputs(preferred, statusFile, limits);
      if (!shallowEqual(validatedInputs, inputs)) {
        const latest = planLaunch(plan.state, inputs);
        if (latest.startRefusal) {
          return new ActionError(latest.startRefusal.code, latest.startRefusal.message, 'refused');
        }
        if (latest.startRequest?.key !== req.key) {
          return new ActionError(
            'draft-changed',
            'launch draft changed before start was sent',
            'refused',
          );
        }
        validatedInputs = inputs;
      }
      return validateCheckGate(req.key, startOptions.requirePassingCheck);
    };
    Object.defineProperty(forward, launchStartGuard, { value: guard });

    // Commit the busy view before handing off to Front. Defer this notification
    // across that call and let Writable drop it if Front published a newer view.
    launch = 'starting';
    const notifyStarted = snapshotWritable.setDeferred({
      ...base,
      snapshot: Object.freeze({
        ...base.snapshot,
        canStart: false,
        launchPhase: 'starting' as const,
      }),
    });
    const finish = () => {
      launch = 'idle';
      refreshStartAvailability();
    };
    let operation: Promise<RunHandle>;
    try {
      operation = front.run.start(req.intent, forward);
    } catch (error) {
      finish();
      throw actionError(error);
    }
    notifyStarted();
    return operation.finally(finish);
  };

  const refreshStartAvailability = (): void => {
    if (disposed) return;
    const startOk = front.controls.get().start.ok;
    if (disposed) return;
    // Only the operation's phase changed. Reactive inputs already publish their
    // own snapshots, and a speed getter must not replace a settled start result.
    const current = snapshotWritable.get();
    const snapshot = current.snapshot;
    snapshotWritable.set({
      ...current,
      snapshot: Object.freeze({
        ...snapshot,
        canEdit: !isRunBusy(front.status.get().run),
        canStart: canStartWith(snapshot, startOk),
        launchPhase: typeof launch === 'object' ? 'disconnecting' : launch,
      }),
    });
  };

  const startBlock = (signal?: AbortSignalLike) => {
    const abort = signal?.aborted
      ? abortedReason(signal, 'start was aborted before it was sent')
      : null;
    if (disposed) return new ActionError('closed', 'the launch draft was disposed', 'refused');
    if (launch !== 'idle')
      return new ActionError(
        'busy',
        'a launch start is already in progress on this draft',
        'refused',
      );
    return abort;
  };

  const draft: LaunchDraft = {
    get: currentSnapshot,
    subscribe: (listener, options) =>
      snapshotWritable.subscribe(({ snapshot }) => listener(snapshot), options),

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
      priorServerDefaultFile = lastObservedConfirmedFile ?? lastServerDefaultFile;
      lastServerDefaultFile = null;
      mode = 'selector';
      if (enableOptions?.initialFilePolicy !== undefined) {
        initialFilePolicy = enableOptions.initialFilePolicy;
      }
      revision += 1;
      notifyInternalAbort('draft-changed');
      cancelAutoCheckTimer();
      abortInFlightCheck(
        new ActionError(
          'draft-changed',
          'launch draft switched to selector mode during check',
          'refused',
        ),
      );
      void reloadConfigsInternal().catch(() => undefined);
    },

    update: (patch: LaunchDraftPatch): void => {
      applyAction({ type: 'update', patch });
    },

    setFreeRun: (enabled: boolean): void => {
      applyAction({ type: 'set-free-run', enabled });
    },

    setConnect: (
      network: string,
      target: ConnectSelection,
      connectOptions?: SetConnectOptions,
    ): void => {
      applyAction({
        type: 'set-connect',
        network,
        target,
        ...(connectOptions !== undefined ? { expect_xl: connectOptions.expect_xl } : {}),
      });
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
      ensureServerDefaultSynced();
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
      const prepared = prepareScenariosFetch(snap.file);
      commit();
      return dispatchScenariosFetch(snap.file, prepared);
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

    previewStart: (override) => {
      ensureServerDefaultSynced();
      try {
        const { state, speed } = startSelection(override);
        return buildSnapshot(speed === undefined ? readPreferredSpeed() : speed, state);
      } catch (error) {
        const { code, message } = actionError(error);
        const reason = { code, message };
        return Object.freeze({
          ...currentSnapshot(),
          canStart: false,
          startRequest: null,
          startRefusal: reason,
          blockingReasons: [reason],
        });
      }
    },

    start: async (startOptions?: LaunchDraftStartOptions): Promise<RunHandle> => {
      const blocked = startBlock();
      if (blocked) throw blocked;
      ensureServerDefaultSynced();
      // Options and preferred speed may call back into the draft. Finish both
      // projections before deciding whether the request still belongs to this draft.
      const before = currentSnapshot();
      const entryRevision = revision;
      let plan: LaunchDraftProjection;
      let base: LaunchDraftProjection;
      let overrideSpeed: DraftSpeed | null | undefined;
      let options: LaunchDraftStartOptions;
      try {
        const signal = startOptions?.signal;
        const optionBlock = startBlock(signal);
        if (optionBlock) throw optionBlock;
        options = {
          signal,
          waitUntil: startOptions?.waitUntil,
          timeoutMs: startOptions?.timeoutMs,
          requirePassingCheck: startOptions?.requirePassingCheck,
        };
        const { state, speed } = startSelection(startOptions?.override);
        overrideSpeed = speed;
        const preferred = readPreferredSpeed();
        plan = buildProjection(speed === undefined ? preferred : speed, state);
        base =
          state === coreState && (speed === undefined || speed === preferred)
            ? plan
            : buildProjection(preferred);
      } catch (error) {
        throw actionError(error);
      }
      const startCtrl = front.controls.get().start;
      const currentBlock = startBlock(options.signal);
      if (currentBlock) throw currentBlock;
      if (entryRevision !== revision || before !== currentSnapshot()) {
        throw new ActionError('draft-changed', 'launch draft changed before start', 'refused');
      }
      const snap = plan.snapshot;
      if (snap.startRefusal !== null || snap.startRequest === null) {
        const refusal = snap.startRefusal ?? {
          code: 'file-unselected',
          message: 'select a configuration file before starting',
        };
        throw new ActionError(refusal.code, refusal.message, 'refused');
      }
      const gate = validateCheckGate(snap.startRequest.key, options.requirePassingCheck);
      if (gate) throw gate;
      if (!startCtrl.ok) {
        throw new ActionError(
          startCtrl.reason?.code ?? 'refused',
          startCtrl.reason?.message ?? 'start is not available right now',
          'refused',
        );
      }
      return dispatchFrontStart(snap.startRequest, plan, base, options, overrideSpeed);
    },

    resetRun: async (target, resetOptions) => {
      const pin = lifetime.capture();
      const sessionSource = low.session.session;
      const session = sessionSource.get();
      const startPaused = readStartPaused(
        resetOptions?.start_paused,
        coreState.selection.start_paused,
      );
      const signal = resetOptions?.signal;
      const blocked = startBlock(signal);
      if (blocked) throw blocked;
      if (!pin.ready || front.status.get().link !== 'online') {
        throw new ActionError('offline', 'the server is not ready for reset', 'refused');
      }
      if (!pin.target || !sameRunTarget(pin.target, target) || !session) {
        throw new ActionError(
          'session-changed',
          'the selected run is no longer current',
          'refused',
        );
      }
      if (
        session.unreadable.some(
          (field) => field === 'intent.connect' || field.startsWith('intent.connect.'),
        )
      ) {
        throw new ActionError(
          'invalid-argument',
          'the registered network selections are unreadable',
          'refused',
        );
      }
      const waitUntil = resetOptions?.waitUntil;
      const timeoutMs = resetOptions?.timeoutMs;
      if (waitUntil !== undefined && waitUntil !== 'accepted' && waitUntil !== 'ready') {
        throw new ActionError(
          'invalid-argument',
          "waitUntil must be 'accepted' or 'ready'",
          'refused',
        );
      }
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
        throw new ActionError(
          'invalid-argument',
          'timeoutMs must be positive and finite',
          'refused',
        );
      }
      if (signal !== undefined && !isAbortSignalLike(signal)) {
        throw new ActionError('invalid-argument', 'invalid signal', 'refused');
      }
      const startInProgress = () =>
        low.run.starting.get() || clientPartsOf(low)?.lifecycleGate.isActive();
      if (startInProgress()) throw new ActionError('busy', 'start in progress', 'refused');
      const run = front.run.attach(pin.target);
      if (
        run.staged_operation !== null ||
        sameRunTarget(clientPartsOf(low)?.runControl.missingParameters ?? null, pin.target)
      ) {
        throw new ActionError(
          'reset-parameters-unavailable',
          'this run used Step-0 parameters that are unavailable for reset',
          'refused',
        );
      }
      let preferred: DraftSpeed | null;
      try {
        preferred = readPreferredSpeed();
      } catch (error) {
        throw actionError(error);
      }
      const validateLimits = (limits: AppInfo['limits']): ActionError | null => {
        const reason = launchSpeedRefusal(preferred, speedLimitsOf(limits));
        return reason ? new ActionError(reason.code, reason.message, 'refused') : null;
      };

      const makeIntent = (checked: CheckResult | null): Intent => {
        const intent: Intent = { ...session.intent };
        const lock = resolveEffectiveTimeLock(
          { connect: intent.connect ?? {}, time_policy: intent.time_policy ?? null },
          checked,
        );
        delete intent.speed;
        if (!lock?.locked && preferred !== null) intent.speed = preferred;
        if (startPaused) intent.start_paused = true;
        else delete intent.start_paused;
        return intent;
      };

      const ac = new AbortController();
      let stopped = false;
      const resetError = (code: string, message: string): ActionError =>
        new ActionError(code, message, stopped ? 'unknown' : 'refused', [], {
          target: pin.target,
          stage: stopped ? 'stop' : 'check',
        });
      const validatePin = (): ActionError | null => {
        if (disposed) return resetError('closed', 'the launch draft was disposed during reset');
        if (!lifetime.isSameRun(pin)) {
          return resetError('session-changed', 'the registered run changed during reset');
        }
        if (!lifetime.isCurrent(pin) || front.status.get().link !== 'online') {
          return resetError('offline', 'the connection changed during reset');
        }
        return null;
      };
      const recheck = () => {
        const error = validatePin() ?? validateLimits(low.limits.get());
        if (error) ac.abort(error);
      };
      const onAbort = () => ac.abort(resetError('aborted', 'reset was aborted'));
      const requireValid = () => {
        if (signal?.aborted) onAbort();
        recheck();
        if (ac.signal.aborted) throw ac.signal.reason;
      };
      requireValid();
      const busy = startBlock(signal);
      if (busy) throw busy;
      launch = 'resetting';
      const onDraftAbort = (cause: 'draft-changed' | 'closed') => {
        if (cause === 'closed')
          ac.abort(resetError(cause, 'the launch draft was disposed during reset'));
      };
      mutationListeners.add(onDraftAbort);
      const subscriptions = [
        low.run.starting.subscribe((busy) => {
          if (busy) ac.abort(resetError('busy', 'concurrent start before handoff'));
        }),
        sessionSource.subscribe(recheck),
        low.limits.subscribe(recheck),
        front.status.subscribe(recheck),
        low.connection.epoch.subscribe(recheck),
      ];
      let detached = false;
      const detach = () => {
        if (detached) return;
        detached = true;
        mutationListeners.delete(onDraftAbort);
        for (const unsubscribe of subscriptions) unsubscribe();
        try {
          signal?.removeEventListener('abort', onAbort);
        } catch {
          // Releasing a caller's signal must not replace the outcome of the reset.
        }
      };
      try {
        signal?.addEventListener('abort', onAbort, { once: true });
        refreshStartAvailability();
        requireValid();
        let intent = makeIntent(session.check);
        const checkOptions = { file: session.file, fresh: true, signal: ac.signal };
        let checked = await front.check(intent, checkOptions);
        requireValid();
        const checkedIntent = makeIntent(checked);
        if (checkedIntent.speed !== intent.speed) {
          intent = checkedIntent;
          checked = await front.check(intent, checkOptions);
          requireValid();
        }
        if (startPaused && (intent.scenario || checked.scenario !== null)) {
          throw resetError('start-paused-with-scenario', 'a scenario run cannot start paused');
        }
        if (checked.result !== 'passed') {
          throw new ActionError(
            'check-failed',
            'configuration check did not pass for reset',
            'refused',
            checked.findings,
          );
        }
        if (startInProgress()) throw resetError('busy', 'start in progress');
        if (
          run.staged_operation !== null ||
          sameRunTarget(clientPartsOf(low)?.runControl.missingParameters ?? null, pin.target)
        )
          throw resetError('reset-parameters-unavailable', 'cannot reproduce Step-0');
        // Never auto-backfill Vector XL channel pins on reset/re-run; refuse before stopping the active run.
        const xlResetNetworks = Object.entries(intent.connect ?? {}).filter(([net, val]) => {
          if (val === 'none' || parseXlTargetValue(val) === null) return false;
          return checked.networks.some((n) => n.name === net && n.kind === 'can');
        });
        if (xlResetNetworks.length > 0) {
          throw resetError(
            'selection-stale',
            'Vector XL connections require explicit channel re-selection before restarting',
          );
        }
        if (isRunActive(sessionSource.get())) {
          stopped = true;
          if (front.status.get().run !== 'stopping') {
            await run.stop({ signal: ac.signal, timeoutMs });
          }
          requireValid();
          await until(sessionSource, (current) => !isRunActive(current), {
            signal: ac.signal,
            timeoutMs,
          });
          requireValid();
        }
        // After handoff a new registration is expected. The guard still checks
        // the original lifetime just before the actual start POST.
        detach();
        requireValid();
        const forward: RunStartOptions = { file: session.file, signal, waitUntil, timeoutMs };
        const guard: LaunchStartGuard = Object.assign(
          (limits: AppInfo['limits']) => validatePin() ?? validateLimits(limits),
          { reset: true },
        );
        Object.defineProperty(forward, launchStartGuard, { value: guard });
        return await front.run.start(intent, forward);
      } catch (error) {
        throw ac.signal.aborted ? ac.signal.reason : actionError(error);
      } finally {
        detach();
        launch = 'idle';
        refreshStartAvailability();
      }
    },

    disconnectMonitorAndStart: async (
      disconnectOptions?: LaunchDraftDisconnectStartOptions,
    ): Promise<RunHandle> => {
      const signal = disconnectOptions?.signal;
      const blocked = startBlock(signal);
      if (blocked) throw blocked;

      ensureServerDefaultSynced();
      const before = currentSnapshot();
      const entryRevision = revision;
      const monitorTimeoutMs = disconnectOptions?.monitorTimeoutMs ?? DEFAULT_MONITOR_TIMEOUT_MS;
      if (!Number.isFinite(monitorTimeoutMs) || monitorTimeoutMs <= 0) {
        throw new ActionError(
          'invalid-argument',
          'options.monitorTimeoutMs must be a finite number > 0',
          'refused',
        );
      }
      const startOptions: LaunchDraftStartOptions = {
        signal,
        waitUntil: disconnectOptions?.waitUntil,
        timeoutMs: disconnectOptions?.timeoutMs,
        requirePassingCheck: disconnectOptions?.requirePassingCheck,
      };

      const initialSnap = buildSnapshot(readPreferredSpeed());
      const initialCtrl = front.controls.get().start;
      const entryInstance = low.session.currentInstance();
      const entryRunId = low.session.session.get()?.id ?? null;
      const currentBlock = startBlock(signal);
      if (currentBlock) throw currentBlock;
      if (entryRevision !== revision || before !== currentSnapshot()) {
        throw new ActionError('draft-changed', 'launch draft changed before start', 'refused');
      }
      if (initialSnap.startRefusal !== null || initialSnap.startRequest === null) {
        const refusal = initialSnap.startRefusal ?? {
          code: 'file-unselected',
          message: 'select a configuration file before starting',
        };
        throw new ActionError(refusal.code, refusal.message, 'refused');
      }
      const initialCheckGate = validateCheckGate(
        initialSnap.startRequest.key,
        startOptions.requirePassingCheck,
      );
      if (initialCheckGate !== null) {
        throw initialCheckGate;
      }
      if (!initialCtrl.ok && !isMonitorBlockReason(initialCtrl.reason)) {
        throw new ActionError(
          initialCtrl.reason?.code ?? 'refused',
          initialCtrl.reason?.message ?? 'start is not available right now',
          'refused',
        );
      }

      const entryStartKey = initialSnap.startRequest.key;
      const hasSessionDrifted = (): boolean =>
        low.session.currentInstance() !== entryInstance ||
        (low.session.session.get()?.id ?? null) !== entryRunId;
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
      const onSessionDrift = () => {
        if (preSendAbortError !== null || !hasSessionDrifted()) return;
        preSendAbortError = new ActionError(
          'draft-changed',
          'the registered run changed before start was sent',
          'refused',
        );
        preSendAc.abort(preSendAbortError);
      };
      const onCallerAbort = () => {
        if (preSendAbortError !== null) return;
        preSendAbortError = abortedReason(signal, 'start was aborted before it was sent');
        preSendAc.abort(preSendAbortError);
      };

      let stopSessionWatch: (() => void) | null = null;
      let stopStatusWatch: (() => void) | null = null;
      const detachPreSendListeners = () => {
        mutationListeners.delete(onDraftAbort);
        for (const unsubscribe of [
          stopSessionWatch,
          stopStatusWatch,
          () => signal?.removeEventListener('abort', onCallerAbort),
        ]) {
          try {
            unsubscribe?.();
          } catch {
            // Ignore cleanup errors.
          }
        }
      };

      const checkPreSend = (): void => {
        const drifted = hasSessionDrifted();
        const aborted = signal?.aborted;
        if (preSendAbortError !== null) throw preSendAbortError;
        if (disposed) {
          throw new ActionError(
            'closed',
            'the launch draft was disposed before start was sent',
            'refused',
          );
        }
        if (drifted || revision !== entryRevision) {
          throw new ActionError(
            'draft-changed',
            'launch draft changed before start was sent',
            'refused',
          );
        }
        if (aborted) throw abortedReason(signal, 'start was aborted before it was sent');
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

      launch = preSendAc;
      try {
        // Attach abort listeners BEFORE commit() so synchronous re-entry inside subscribers is caught.
        mutationListeners.add(onDraftAbort);
        stopSessionWatch = low.session.session.subscribe(onSessionDrift);
        stopStatusWatch = front.status.subscribe(onSessionDrift);
        signal?.addEventListener('abort', onCallerAbort, { once: true });
        commit();

        // Re-check all pre-send guards after commit() before calling front.canMonitor.stop().
        checkPreSend();
        if (currentSnapshot().startRequest?.key !== entryStartKey) {
          throw new ActionError(
            'draft-changed',
            'launch draft changed before start was sent',
            'refused',
          );
        }

        // Pre-send Phase A: stop external CAN monitor
        await racePreSend(front.canMonitor.stop());

        // Pre-send Phase B: wait for server controls to clear the monitor block
        const waitResult = await waitUntilMonitorCleared(monitorTimeoutMs, preSendAc.signal);

        checkPreSend();
        if (!waitResult.cleared) {
          throw new ActionError(
            'can-monitor-active',
            'external CAN monitor did not disconnect in time',
            'refused',
          );
        }

        const beforeFinal = currentSnapshot();
        const finalPlan = buildProjection(readPreferredSpeed());
        const finalSnap = finalPlan.snapshot;
        const finalCtrl = front.controls.get().start;
        checkPreSend();
        if (beforeFinal !== currentSnapshot()) {
          throw new ActionError(
            'draft-changed',
            'launch draft changed before start was sent',
            'refused',
          );
        }
        if (finalSnap.startRefusal !== null || finalSnap.startRequest === null) {
          const refusal = finalSnap.startRefusal ?? {
            code: 'file-unselected',
            message: 'select a configuration file before starting',
          };
          throw new ActionError(refusal.code, refusal.message, 'refused');
        }
        if (finalSnap.startRequest.key !== entryStartKey) {
          throw new ActionError(
            'draft-changed',
            'launch draft target changed before start was sent',
            'refused',
          );
        }
        const finalCheckGate = validateCheckGate(
          finalSnap.startRequest.key,
          startOptions.requirePassingCheck,
        );
        if (finalCheckGate !== null) {
          throw finalCheckGate;
        }
        if (!finalCtrl.ok) {
          throw new ActionError(
            finalCtrl.reason?.code ?? 'refused',
            finalCtrl.reason?.message ?? 'start is not available after disconnecting monitor',
            'refused',
          );
        }

        // The monitor's abort signal is private to the wait. Listener cleanup
        // can reenter, so run it in finally after either refusal or handoff to Front.
        return dispatchFrontStart(finalSnap.startRequest, finalPlan, finalPlan, startOptions);
      } finally {
        detachPreSendListeners();
        if (launch === preSendAc) {
          launch = 'idle';
          refreshStartAvailability();
        }
      }
    },

    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      cancelAutoCheckTimer();
      notifyInternalAbort('closed');
      mutationListeners.clear();

      const cAc = configsAbort;
      configsAbort = null;
      cAc?.abort(new ActionError('closed', 'the launch draft was disposed', 'refused'));

      abortInFlightScenarios(new ActionError('closed', 'the launch draft was disposed', 'refused'));
      abortInFlightCheck(new ActionError('closed', 'the launch draft was disposed', 'refused'));

      launch = 'idle';

      for (const unsub of unsubs.splice(0, unsubs.length)) {
        unsub();
      }
      commit();
    },
  };
  return bindLaunchOwner(draft, front);
}
