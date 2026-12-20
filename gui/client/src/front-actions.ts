// The Promise operations of the front door. Standalone time operations use Candidate 1
// (`POST /api/time` with `wait: true` and `if_time_epoch` CAS for advancing commands): the server
// allocates a non-colliding wire ID and returns the authoritative `decision: TimeCommandDecision`,
// while `pause`, `resume`, `step`, and `runUntil` confirm completion strictly via WS `state` on the
// same target `T = (instance, run_id)` and WebSocket connection epoch `L`.
import { clientVariableBinder, longRequestMs, type GuiClient } from './client';
import {
  HttpError,
  HttpTransport,
  type RequestDispatchHooks,
  attachRequestHooks,
  errorMessage,
  preSendErrorOf,
} from './http';
import type { LaunchStartGuard } from './launch-owner';
import type {
  AbortSignalLike,
  FrontControls,
  Intent,
  OperationName,
  RunActionOptions,
  RunState,
  StepWindow,
  TimeActionOptions,
} from './front-types';
import { ActionError } from './front-types';
import type { Snapshot } from './front-compose';
import type { StopCapture } from './run';
import {
  readSessionSyncedPin,
  sameOptionalRunTarget,
  sameRunTarget,
  type RunTarget,
} from './session';
import { isRunActive } from './session-state';
import { linkOf, linkProblem, runOf } from './front-compose';
import {
  readCheckResponse,
  readStepWindowWire,
  readTimeResponse,
  type CheckResult,
  type CheckTextRequest,
  type ConfigText,
  type RunAck,
  type RunRequest,
  type SavedConfig,
  type StateReport,
  type TimeCommandDecision,
} from './protocol';
import { isAbortSignalLike } from './variables';
import { validateRunUntilMs } from './time-validation';
import { ErrorSink, Readable, Writable } from './values';
import {
  PRE_SEND_503_CODES,
  extractOperationFromDetail,
  normalizeOperationDetail,
} from './write-outcome';

/** The time operations. */
type TimeOperation = 'pause' | 'resume' | 'step' | 'speed' | 'run_until';

/** A failed action, kept for `status.problem`. */
export interface Failure {
  error: ActionError;
  /** `status.run` when it happened: the failure goes when that changes. */
  run: RunState;
  /** Later is newer. */
  stamp: number;
}

/** What the operations read from the rest of the front. */
export interface ActionSources {
  low: GuiClient;
  http: HttpTransport;
  startRun?(
    request: RunRequest,
    options?: {
      canSend?: () => boolean;
      onSend?: () => void;
      signal?: AbortSignalLike;
      timeoutMs?: number;
    },
  ): Promise<RunAck>;
  readonly stopConfirmedFor: Readable<RunTarget | null>;
  captureStop(target?: RunTarget | null): StopCapture;
  hasUnobservedStart?(): boolean;
  runSwitchSeq?(): number;
  connectionEpoch?: Readable<number>;
  snapshot(): Snapshot;
  controls(): FrontControls;
  run(): RunState;
  /** The start-up file (null if there is none). */
  initialFile(): string | null;
  /** How long to wait for the launcher's answer to a time command (ms). */
  answerTimeoutMs: number;
  onError: ErrorSink;
  /** The next stamp (shared with the other sources of problems). */
  stamp(): number;
  /** Optional observer called when a non-text `check()` resolves. */
  onCheck?(result: CheckResult, file: string | null): void;
}

/** Discriminated target-pin result returned by `FrontActions.waitForSync`. */
export interface WaitSyncResult {
  readonly pinned: boolean;
  readonly target: RunTarget | null;
  readonly instance?: string | null;
}

/** Server maximum `wait_timeout_ms` for `POST /api/time` with `wait: true`. */
const SERVER_TIME_WAIT_TIMEOUT_MAX_MS = 60_000;

/** Pre-step phases in which `pause()` may resolve with `paused === true` and `paused_at_ns === null`. */
const PRE_STEP_PAUSE_PHASES = new Set(['checking', 'starting', 'waiting']);

/** Allowed option keys for `TimeActionOptions`. */
const TIME_ACTION_OPTION_FIELDS = new Set(['target', 'signal', 'timeoutMs']);

/** Allowed option keys for `RunActionOptions` (RunHandle operations; target is permanently bound). */
const RUN_ACTION_OPTION_FIELDS = new Set(['signal', 'timeoutMs']);

function isAbortDomError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { name?: unknown }).name === 'AbortError';
}

function abortedActionError(
  signal: AbortSignalLike | null | undefined,
  fallbackMessage: string,
  outcome: 'refused' | 'unknown',
): ActionError {
  const reason = signal?.reason;
  if (reason instanceof ActionError) return reason;
  const message =
    reason instanceof Error && reason.name !== 'AbortError' && reason.message
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : fallbackMessage;
  return new ActionError('aborted', message, outcome);
}

function normalizeActionErrorDetail(detail: unknown): {
  readonly detail: unknown;
  readonly hasNormalizedTime: boolean;
} {
  if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) {
    return { detail, hasNormalizedTime: false };
  }
  const rec = detail as Record<string, unknown>;
  const rawTime = rec['time'];
  if (typeof rawTime === 'object' && rawTime !== null && !Array.isArray(rawTime)) {
    try {
      const normalizedTime = readStepWindowWire(rawTime, 'error.detail.time');
      return { detail: { ...rec, time: normalizedTime }, hasNormalizedTime: true };
    } catch {
      return { detail, hasNormalizedTime: false };
    }
  }
  return { detail, hasNormalizedTime: false };
}

/**
 * Turns what went wrong on the way to the server into an ActionError following §6 outcome precedence:
 * 1. `detail.mutated === true` (or `detail.mutated !== false` with known side effects `operation` /
 *    normalized `detail.time`) -> `'unknown'` (even on HTTP 409; preserves `normalizedDetail` and `operation`).
 * 2. `detail.mutated === false` + HTTP 4xx (or pre-send allowlisted 503) -> `'refused'` (never downgrades unconfirmed 5xx).
 * 3. Standard HTTP 4xx (without `mutated: true` or known side effects) or pre-send allowlisted 503 -> `'refused'`.
 * 4. Network drop, abort, timeout, or 5xx -> `'unknown'`.
 */
export function actionError(error: unknown, fallbackRunId = ''): ActionError {
  if (error instanceof ActionError) return error;
  const preSend = preSendErrorOf(error);
  if (preSend !== undefined) {
    if (preSend.error !== undefined) {
      return actionError(preSend.error, fallbackRunId);
    }
    if (preSend.code === 'aborted') {
      return new ActionError('aborted', 'the request was aborted before it was sent', 'refused');
    }
    const cause = preSend.cause ?? error;
    const ae = new ActionError(preSend.code ?? 'failed', errorMessage(cause), 'refused');
    if (preSend.cause !== undefined) {
      Object.defineProperty(ae, 'cause', {
        value: preSend.cause,
        configurable: true,
        writable: true,
      });
    }
    return ae;
  }
  if (isAbortDomError(error)) {
    const msg =
      error instanceof Error && error.message ? error.message : 'the operation was aborted';
    return new ActionError('aborted', msg, 'unknown');
  }
  if (error instanceof HttpError) {
    const rawDetail = error.problem?.detail;
    const { detail: normalizedDetail, hasNormalizedTime } = normalizeActionErrorDetail(rawDetail);
    const mutated =
      error.problem?.mutated !== undefined
        ? error.problem.mutated
        : typeof rawDetail === 'object' && rawDetail !== null
          ? (rawDetail as Record<string, unknown>)['mutated']
          : undefined;
    const operation =
      extractOperationFromDetail(rawDetail, fallbackRunId, error.problem?.state) ??
      (error.problem?.operation !== undefined
        ? normalizeOperationDetail(error.problem.operation, fallbackRunId, error.problem.state)
        : null);
    if (error.status === 0) {
      if (error.timedOut) {
        return new ActionError(
          'no-answer',
          `${error.message}: the server may have done it; look at status and clock before you send it again`,
          'unknown',
          [],
          normalizedDetail,
          operation,
        );
      }
      if (error.statusText === 'aborted') {
        return new ActionError(
          'aborted',
          'the request was aborted',
          'unknown',
          [],
          normalizedDetail,
          operation,
        );
      }
      return new ActionError(
        'network',
        `${error.message}: the request did not reach the server`,
        'unknown',
        [],
        normalizedDetail,
        operation,
      );
    }
    const code = error.problem?.code ?? `http-${error.status}`;
    const findings = error.problem?.findings ?? [];
    const hasKnownSideEffect = operation !== null || hasNormalizedTime;
    let outcome: 'refused' | 'unknown';
    if (mutated === true || (mutated !== false && hasKnownSideEffect)) {
      outcome = 'unknown';
    } else if (error.status >= 400 && error.status < 500) {
      outcome = 'refused';
    } else if (error.status === 503) {
      if (code === 'shutting-down') {
        outcome = mutated === false ? 'refused' : 'unknown';
      } else if (PRE_SEND_503_CODES.has(code)) {
        outcome = 'refused';
      } else {
        outcome = 'unknown';
      }
    } else {
      outcome = 'unknown';
    }
    return new ActionError(code, error.message, outcome, findings, normalizedDetail, operation);
  }
  return new ActionError('failed', errorMessage(error), 'unknown');
}

interface ActiveTimeOp {
  readonly op: TimeOperation;
  stage: 'sent' | 'moving';
  expectedEpoch?: number;
  readonly cancel: (error: ActionError, report?: boolean) => void;
  readonly cancelOnClose: () => void;
}

/** Why a check that waited was not sent. */
const closedCheck = () =>
  new ActionError('closed', 'the client was closed before the check was sent', 'refused');

/** A check that waits for its turn or is on its way. */
interface QueuedCheck {
  /**
   * The request as JSON: a check of the same request shares this one. `describe:` and the request as JSON: a describe
   * of the same file and variant. null: a check of a text, which nothing shares.
   */
  key: string | null;
  /** The signal of each caller (null: one that cannot abort). */
  callers: (AbortSignalLike | null)[];
  promise: Promise<CheckResult>;
  /** Settles after physical HTTP work (or skip) for this slot is done, so the next queued check can start. */
  done: Promise<void>;
  /** Registers an additional shared caller signal so aborting all callers while queued aborts immediately. */
  addCaller(signal: AbortSignalLike | null): Promise<CheckResult>;
  /** Called by dispose(): settles immediately with refused (before handoff) or unknown (after handoff). */
  cancelOnClose(): void;
}

/** The fields of an `Intent` (what `run.start()` takes). */
const INTENT_FIELDS = new Set([
  'vehicle_sil_run_request',
  'disable',
  'enable',
  'manual',
  'scenario',
  'case',
  'after_scenario',
  'record',
  'record_after_fail_ms',
  'record_events',
  'record_can',
  'can_max_bytes',
  'variant',
  'params',
  'speed',
  'start_paused',
  'stop_at_ms',
  'late_tolerance_ms',
  'strict',
  'connect',
  'time_policy',
]);

/** The fields of an `Intent` that a check of a text takes. */
const TEXT_INTENT_FIELDS = new Set(['vehicle_sil_run_request', 'variant', 'strict']);

/** Maximum delay accepted by 32-bit platform timers (`setTimeout`). */
const TIMER_MAX_MS = 2_147_483_647;

/** The refusal when there is no file to use. */
export const noFileError = (): ActionError =>
  new ActionError(
    'no-file',
    'no configuration file was given and the server has none to start with: pass { file } (a path from front.configs())',
    'refused',
  );

export function validateRunActionOptions(rawOptions: unknown): RunActionOptions | ActionError {
  if (rawOptions === undefined) return {};
  if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
    return new ActionError(
      'invalid-argument',
      'run action options must be an object ({ signal?, timeoutMs? })',
      'refused',
    );
  }
  const candidate = rawOptions as Record<string, unknown>;
  if ('target' in candidate || 'instance' in candidate || 'run_id' in candidate) {
    return new ActionError(
      'invalid-argument',
      'RunHandle operations are permanently bound to their run and do not accept target, instance, or run_id',
      'refused',
    );
  }
  const unknown = Object.keys(candidate).filter((k) => !RUN_ACTION_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    return new ActionError(
      'unknown-field',
      `run action options have ${unknown.join(', ')}, which are not known: the fields are ${[...RUN_ACTION_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const signal = candidate['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    return new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const timeoutMs = candidate['timeoutMs'];
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    return new ActionError(
      'invalid-argument',
      'options.timeoutMs must be a finite number of milliseconds greater than 0',
      'refused',
    );
  }
  return candidate as RunActionOptions;
}

function validateTimeActionOptions(rawOptions: unknown): TimeActionOptions | ActionError {
  if (rawOptions === undefined) return {};
  if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
    return new ActionError(
      'invalid-argument',
      'time action options must be an object ({ target?, signal?, timeoutMs? })',
      'refused',
    );
  }
  const candidate = rawOptions as Record<string, unknown>;
  if ('instance' in candidate || 'run_id' in candidate) {
    return new ActionError(
      'invalid-argument',
      'pass { target: { instance, run_id } } instead of a bare RunTarget object',
      'refused',
    );
  }
  const unknown = Object.keys(candidate).filter((k) => !TIME_ACTION_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    return new ActionError(
      'unknown-field',
      `time action options have ${unknown.join(', ')}, which are not known: the fields are ${[...TIME_ACTION_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const target = candidate['target'];
  if (target !== undefined && target !== null) {
    if (typeof target !== 'object' || Array.isArray(target)) {
      return new ActionError(
        'invalid-argument',
        'options.target must be a { instance, run_id } object or null',
        'refused',
      );
    }
    const t = target as Record<string, unknown>;
    if (
      typeof t['instance'] !== 'string' ||
      t['instance'].length === 0 ||
      typeof t['run_id'] !== 'string' ||
      t['run_id'].length === 0
    ) {
      return new ActionError(
        'invalid-argument',
        'options.target must have non-empty string instance and run_id',
        'refused',
      );
    }
  }
  const signal = candidate['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    return new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const timeoutMs = candidate['timeoutMs'];
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    return new ActionError(
      'invalid-argument',
      'options.timeoutMs must be a finite number of milliseconds greater than 0',
      'refused',
    );
  }
  return candidate as TimeActionOptions;
}

const timeSendGate = Symbol.for('vehicle-sil.time-send-gate');

/** Internal send guard for a screen action that has already crossed an asynchronous write boundary. */
export function guardedTimeOptions(
  options: TimeActionOptions,
  check: () => ActionError | null,
): TimeActionOptions {
  Object.defineProperty(options, timeSendGate, { value: check });
  return options;
}

interface StopInFlightEntry {
  readonly key: object | string;
  readonly promise: Promise<void>;
  readonly isHandedOff: () => boolean;
  readonly addWaiter: (
    signal: AbortSignalLike | undefined,
    timeoutMs: number | undefined,
  ) => Promise<void>;
  readonly cancel: () => void;
}

export class FrontActions {
  private readonly busyValue: Writable<ReadonlySet<OperationName>>;
  private readonly failureValue: Writable<Failure | null>;
  private readonly activeTimeOps = new Set<ActiveTimeOp>();
  private activeStart: { cancel: () => void } | null = null;
  private pendingStartNotify: (() => void) | null = null;
  private readonly inFlight = new Map<'stop' | 'force_stop', StopInFlightEntry>();
  private readonly syncCancelers = new Set<() => void>();
  private syncingStop: {
    promise: Promise<void>;
    startEpoch: number;
    entryKey: string | null;
  } | null = null;
  private syncingForceStop: {
    promise: Promise<void>;
    startEpoch: number;
    entryKey: string | null;
  } | null = null;
  private startEpoch = 0;
  /** The checks not answered yet, in the order they are sent: the first is on its way, the others wait. */
  private readonly checks: QueuedCheck[] = [];
  private readonly stops: (() => void)[] = [];
  private disposed = false;

  readonly busy: Readable<ReadonlySet<OperationName>>;
  readonly failure: Readable<Failure | null>;

  constructor(private readonly src: ActionSources) {
    this.busyValue = new Writable<ReadonlySet<OperationName>>(new Set(), Object.is, src.onError);
    this.failureValue = new Writable<Failure | null>(null, Object.is, src.onError);
    this.busy = this.busyValue.readonly();
    this.failure = this.failureValue.readonly();
    this.stops.push(
      src.low.run.starting.subscribe((starting) => {
        if (!starting || !this.pendingStartNotify) return;
        const notify = this.pendingStartNotify;
        this.pendingStartNotify = null;
        notify();
      }),
    );
  }

  private currentLinkEpoch(): number {
    return this.src.connectionEpoch ? this.src.connectionEpoch.get() : 0;
  }

  private hasUnobservedStart(): boolean {
    if (this.src.hasUnobservedStart) return this.src.hasUnobservedStart();
    return this.src.low.run.starting.get();
  }

  // --- run ---------------------------------------------------------------------------------------

  validateIntentFields(intent: Intent): ActionError | null {
    if (typeof intent !== 'object' || intent === null || Array.isArray(intent)) {
      return new ActionError('invalid-argument', 'intent must be an object', 'refused');
    }
    const unknown = Object.keys(intent).filter((k) => !INTENT_FIELDS.has(k));
    if (unknown.length > 0) {
      return new ActionError(
        'unknown-field',
        `the intent has ${unknown.join(', ')}, which start and check do not know: the fields are ${[...INTENT_FIELDS].join(', ')}`,
        'refused',
      );
    }
    return null;
  }

  buildRunRequest(intent: Intent, file?: string): RunRequest | ActionError {
    return this.requestOf(intent, file !== undefined ? { file } : {});
  }

  dispatchStart(
    request: RunRequest,
    options: {
      signal?: AbortSignalLike;
      timeoutMs?: number;
      launchGuard?: LaunchStartGuard;
      onAck?: (ack: RunAck) => void;
    } = {},
  ): Promise<RunAck> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', 'the client was closed before start was sent', 'refused'),
      );
    }
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(
        abortedActionError(signal, 'start was aborted before it was sent', 'refused'),
      );
    }
    const own = this.refusalOfStart();
    if (own) return this.fail(own);
    const timeoutMs = options.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      return this.fail(
        new ActionError(
          'invalid-argument',
          'options.timeoutMs must be a finite number of milliseconds greater than 0',
          'refused',
        ),
      );
    }
    this.startEpoch += 1;
    let resolveStart!: (ack: RunAck) => void;
    let rejectStart!: (reason: unknown) => void;
    const promise = new Promise<RunAck>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    let finished = false;
    let handedOff = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reqAc = new AbortController();

    const cleanup = () => {
      clearTimeout(timer);
      timer = undefined;
      if (this.activeStart === entry) {
        this.activeStart = null;
      }
      if (signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
      }
      this.setBusy('start', false);
    };

    const finishErr = (err: ActionError, recordError: boolean) => {
      if (finished) return;
      finished = true;
      cleanup();
      try {
        reqAc.abort(err);
      } catch {
        // Ignore transport abort hook errors; public promise already settles cleanly.
      }
      rejectStart(recordError ? this.record(err) : err);
    };

    const onAbort = () => {
      const err = abortedActionError(
        signal,
        handedOff ? 'start was aborted after being sent' : 'start was aborted before it was sent',
        handedOff ? 'unknown' : 'refused',
      );
      finishErr(err, false);
    };

    const entry = {
      cancel: () => {
        if (handedOff) {
          finishErr(
            new ActionError('closed', 'the client was closed before start was done', 'unknown'),
            true,
          );
        } else {
          finishErr(
            new ActionError('closed', 'the client was closed before start was sent', 'refused'),
            false,
          );
        }
      },
    };

    const checkStartPreSend = (): ActionError | null => {
      if (this.disposed) {
        return new ActionError('closed', 'the client was closed before start was sent', 'refused');
      }
      if (signal?.aborted) {
        return abortedActionError(signal, 'start was aborted before it was sent', 'refused');
      }
      const snap = this.src.snapshot();
      const link = linkOf(snap);
      if (link !== 'online') {
        const why = linkProblem(snap);
        return new ActionError(
          link === 'connecting' ? 'offline' : link,
          why?.message ?? link,
          'refused',
        );
      }
      if (request.if_current !== undefined) {
        if (
          this.src.low.session.currentInstance() !== request.if_current.instance ||
          (this.src.low.session.session.get()?.id ?? null) !== request.if_current.run_id
        ) {
          return new ActionError(
            'session-changed',
            'the registered run changed before start was sent',
            'refused',
          );
        }
      }
      const busy = this.refuseActiveStart(snap);
      if (busy) return busy;
      return (
        options.launchGuard?.(snap.limits, snap.session?.file ?? this.src.initialFile()) ?? null
      );
    };

    const canSend = (): boolean => {
      if (finished) return false;
      let refusal: ActionError | null;
      try {
        refusal = checkStartPreSend();
      } catch (error) {
        const failure = actionError(error);
        refusal = new ActionError(failure.code, failure.message, 'refused');
      }
      if (refusal) {
        finishErr(
          refusal,
          refusal.code !== 'closed' &&
            refusal.code !== 'aborted' &&
            refusal.code !== 'draft-changed',
        );
      }
      return !finished;
    };

    try {
      signal?.addEventListener('abort', onAbort, { once: true });
    } catch (err) {
      if (!finished) {
        finished = true;
        cleanup();
        rejectStart(err);
      }
      return promise;
    }
    if (!canSend()) return promise;

    this.activeStart = entry;
    const priorFailure = this.failureValue.get();
    this.pendingStartNotify = () => {
      if (this.disposed || finished) return;
      this.setBusy('start', true);
      if (!this.disposed && !finished && this.failureValue.get() === priorFailure) {
        this.failureValue.set(null);
      }
    };

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        finishErr(
          new ActionError(
            'timeout',
            `start did not complete within ${timeoutMs / 1000} s: look at status before you start again`,
            handedOff ? 'unknown' : 'refused',
          ),
          true,
        );
      }, this.timeoutDelayMs(timeoutMs));
    }

    const startOpts = {
      canSend,
      onSend: () => {
        handedOff = true;
      },
      signal: reqAc.signal,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
    const start = this.src.startRun
      ? this.src.startRun(request, startOpts)
      : this.src.low.run.start(request);
    this.pendingStartNotify = null;
    start.then(
      (started) => {
        if (finished) return;
        finished = true;
        options.onAck?.(started);
        cleanup();
        resolveStart(started);
      },
      (error: unknown) => {
        if (finished) return;
        finishErr(actionError(error), true);
      },
    );
    return promise;
  }

  refuseActiveStart(snap = this.src.snapshot()): ActionError | null {
    if (runOf(snap) === 'stopping') {
      return new ActionError(
        'stopping',
        'a run is stopping: wait until it finishes before starting another',
        'refused',
      );
    }
    if (isRunActive(snap.session)) {
      return new ActionError('already-running', 'a run is already active', 'refused');
    }
    return null;
  }

  isStopConfirmed(): boolean {
    const confirmed = this.src.stopConfirmedFor.get();
    const currentTarget = this.src.low.session.currentTarget();
    const session = this.src.low.session.session.get();
    return (
      confirmed !== null &&
      currentTarget !== null &&
      sameRunTarget(confirmed, currentTarget) &&
      session !== null &&
      isRunActive(session) &&
      session.id === confirmed.run_id
    );
  }

  /**
   * Checks what `intent` would start (`api/check`). Its failure is the caller's: it is not kept for `status.problem`.
   * One check at a time: a check is sent after the answer to the one before (the server runs them one at a time, and
   * refuses with `check-busy` when too many wait). A check of the same request as one that waits or is on its way
   * shares it (the parts and the screen of a page check the same page intent); with `fresh`, only one that waits (a
   * check that the user asks for again reads the file as it is now). A check whose callers have all aborted
   * (`signal`) while it waits is not sent, and neither is one that waits when the client closes (`closed`).
   */
  check(
    intent: Intent = {},
    options: { file?: string; text?: string; signal?: AbortSignalLike; fresh?: boolean } = {},
  ): Promise<CheckResult> {
    const request =
      options.text === undefined
        ? this.requestOf(intent, options)
        : this.textRequestOf(intent, options.file, options.text);
    if (request instanceof ActionError) return Promise.reject(request);
    if (this.disposed) return Promise.reject(closedCheck());
    const signal = options.signal ?? null;
    if (signal?.aborted) {
      return Promise.reject(
        abortedActionError(signal, 'the check was aborted before it was sent', 'refused'),
      );
    }
    // A check of a text takes its place in the line but shares nothing: its key is null, which no other check has
    const key = options.text === undefined ? JSON.stringify(request) : null;
    const going =
      key === null
        ? undefined
        : this.checks.find(
            (c) =>
              c.key === key &&
              !(options.fresh && c === this.checks[0]) &&
              !(c.callers.length > 0 && c.callers.every((s) => s?.aborted)),
          );
    if (going) {
      return going.addCaller(signal);
    }
    return this.enqueue(key, signal, (httpSignal, dispatchHooks) =>
      this.sendCheckRequest('api/check', request, httpSignal, dispatchHooks).then((result) => {
        if (!this.disposed && options.text === undefined) {
          this.src.onCheck?.(result, options.file ?? this.src.initialFile());
        }
        return result;
      }),
    );
  }

  /** Reads a configuration file as it is saved. Its failure is the caller's: it is not kept for `status.problem`. */
  readConfig(options: { file?: string } = {}): Promise<ConfigText> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError(
          'closed',
          'the client was closed before reading the configuration',
          'refused',
        ),
      );
    }
    const named = options.file ?? this.src.initialFile();
    if (named === null) return Promise.reject(noFileError());
    return this.src.low.config(named).catch((error: unknown) => {
      throw actionError(error);
    });
  }

  /** Saves a text as a configuration file. Its failure is the caller's: it is not kept for `status.problem`. */
  saveConfig(options: { file?: string; text: string; stamp: string | null }): Promise<SavedConfig> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError(
          'closed',
          'the client was closed before saving the configuration',
          'refused',
        ),
      );
    }
    const file = options.file ?? this.src.initialFile();
    if (file === null) return Promise.reject(noFileError());
    return this.src.low
      .saveConfig({ file, text: options.text, stamp: options.stamp })
      .catch((error: unknown) => {
        throw actionError(error);
      });
  }

  /** Describes the participants of the saved file again. It waits in the line of the checks; it shares only with a describe of the same file and variant. */
  describeAgain(options: { file?: string; variant?: string } = {}): Promise<CheckResult> {
    const file = options.file ?? this.src.initialFile();
    if (file === null) return Promise.reject(noFileError());
    if (this.disposed) return Promise.reject(closedCheck());
    const request = {
      file,
      ...(options.variant !== undefined ? { variant: options.variant } : {}),
    };
    // A describe of the same file and variant that waits or is on its way is shared (pressing again does not start
    // every executable once more). Its answer is the caller's alone: it does not go through `record()`.
    const key = `describe:${JSON.stringify(request)}`;
    const going = this.checks.find((c) => c.key === key);
    if (going) {
      return going.addCaller(null);
    }
    return this.enqueue(key, null, (httpSignal, dispatchHooks) =>
      this.sendCheckRequest('api/describe', request, httpSignal, dispatchHooks),
    );
  }

  private sendCheckRequest(
    path: 'api/check' | 'api/describe',
    body: unknown,
    signal: AbortSignalLike,
    dispatchHooks: RequestDispatchHooks,
  ): Promise<CheckResult> {
    const req = attachRequestHooks(
      {
        method: 'POST',
        path,
        body,
        timeoutMs: longRequestMs(this.src.low.limits.get()),
        signal,
      },
      dispatchHooks,
    );
    return new Promise<CheckResult>((resolve, reject) => {
      try {
        this.src.http(req, (outcome) => {
          if (!outcome.ok) {
            reject(outcome.error);
            return;
          }
          try {
            resolve(readCheckResponse(outcome.body));
          } catch (error) {
            reject(error);
          }
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  /** The line of the checks: one is sent after the answer to the one before. `key` null: nothing is shared. */
  private enqueue(
    key: string | null,
    initialSignal: AbortSignalLike | null,
    run: (httpSignal: AbortSignalLike, dispatchHooks: RequestDispatchHooks) => Promise<CheckResult>,
  ): Promise<CheckResult> {
    const callers: (AbortSignalLike | null)[] = [initialSignal];
    const httpAc = new AbortController();
    let sending = false;
    let handedOff = false;
    let settled = false;
    let resolvePromise!: (result: CheckResult) => void;
    let rejectPromise!: (reason: unknown) => void;
    const promise = new Promise<CheckResult>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const cleanups: (() => void)[] = [];
    const removeListeners = () => {
      const list = cleanups.splice(0, cleanups.length);
      for (const off of list) {
        try {
          off();
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
      }
    };
    const removeFromQueue = () => {
      const idx = this.checks.indexOf(entry);
      if (idx !== -1) this.checks.splice(idx, 1);
    };
    const finishOk = (result: CheckResult) => {
      if (settled) return;
      settled = true;
      removeListeners();
      removeFromQueue();
      resolvePromise(result);
    };
    const finishErr = (error: ActionError) => {
      if (settled) return;
      settled = true;
      removeListeners();
      removeFromQueue();
      rejectPromise(error);
    };

    const checkPreSendRefusal = (): ActionError | null => {
      if (this.disposed) return closedCheck();
      if (callers.length > 0 && callers.every((s) => s?.aborted)) {
        return abortedActionError(
          callers[0]!,
          'the check was aborted before it was sent',
          'refused',
        );
      }
      return null;
    };

    const checkAllAbortedWhileQueued = () => {
      // Once startSend() has entered pre-send preparation, keep the slot in the queue so
      // beforeDispatch refuses the HTTP send (or lets a surviving caller finish) in strict order.
      if (settled || sending || handedOff) return;
      const refusal = checkPreSendRefusal();
      if (refusal) {
        finishErr(refusal);
      }
    };

    const watchCaller = (sig: AbortSignalLike | null) => {
      if (!sig || settled || handedOff) return;
      const onAbort = () => checkAllAbortedWhileQueued();
      sig.addEventListener('abort', onAbort, { once: true });
      if (settled || handedOff) {
        try {
          sig.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        return;
      }
      if (sig.aborted) {
        try {
          sig.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        checkAllAbortedWhileQueued();
        return;
      }
      cleanups.push(() => {
        try {
          sig.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
      });
    };

    const entry: QueuedCheck = {
      key,
      callers,
      promise,
      done,
      addCaller: (sig) => {
        callers.push(sig);
        const cleanupStart = cleanups.length;
        try {
          watchCaller(sig);
        } catch (err) {
          const idx = callers.lastIndexOf(sig);
          if (idx !== -1) callers.splice(idx, 1);
          const added = cleanups.splice(cleanupStart, cleanups.length - cleanupStart);
          for (const off of added) {
            try {
              off();
            } catch {
              // Ignore removeEventListener errors during cleanup.
            }
          }
          checkAllAbortedWhileQueued();
          return Promise.reject(err);
        }
        return promise;
      },
      cancelOnClose: () => {
        if (settled) return;
        if (handedOff) {
          finishErr(
            new ActionError('closed', 'the client was closed before the check was done', 'unknown'),
          );
          try {
            httpAc.abort(new Error('the client was closed'));
          } catch {
            // Ignore transport abort hook errors during dispose.
          }
          resolveDone();
        } else {
          finishErr(closedCheck());
          resolveDone();
        }
      },
    };

    try {
      watchCaller(initialSignal);
    } catch (err) {
      if (!settled) {
        settled = true;
        removeListeners();
        resolveDone();
        rejectPromise(err);
        return promise;
      }
      promise.catch(() => undefined);
      removeListeners();
      resolveDone();
      return Promise.reject(err);
    }
    if (settled) {
      resolveDone();
      return promise;
    }
    if (this.disposed) {
      finishErr(closedCheck());
      resolveDone();
      return promise;
    }

    const before = this.checks.at(-1)?.done ?? null;
    this.checks.push(entry);

    const startSend = () => {
      if (settled) {
        resolveDone();
        return;
      }
      const preSendRefusal = checkPreSendRefusal();
      if (preSendRefusal) {
        finishErr(preSendRefusal);
        resolveDone();
        return;
      }
      sending = true;
      run(httpAc.signal, {
        beforeDispatch: () => {
          removeListeners();
          return settled ? closedCheck() : checkPreSendRefusal();
        },
        onDispatch: () => {
          handedOff = true;
        },
      }).then(
        (result) => {
          finishOk(result);
          resolveDone();
        },
        (error: unknown) => {
          finishErr(actionError(error));
          resolveDone();
        },
      );
    };

    if (before) {
      before.then(startSend, startSend);
    } else {
      startSend();
    }
    return promise;
  }

  /** The body of api/run and api/check for `intent`, or why it cannot be sent. */
  private requestOf(intent: Intent, options: { file?: string }): RunRequest | ActionError {
    const file = options.file ?? this.src.initialFile();
    if (file === null) return noFileError();
    const fieldError = this.validateIntentFields(intent);
    if (fieldError) return fieldError;
    // The server takes the intent as the request file has it: a choice that is not made is not sent (no null)
    return {
      file,
      disable: intent.disable ?? [],
      ...(intent.vehicle_sil_run_request
        ? { vehicle_sil_run_request: intent.vehicle_sil_run_request }
        : {}),
      ...(intent.enable ? { enable: intent.enable } : {}),
      ...(intent.manual ? { manual: intent.manual } : {}),
      ...(intent.scenario !== undefined ? { scenario: intent.scenario } : {}),
      ...(intent.case !== undefined ? { case: intent.case } : {}),
      ...(intent.after_scenario !== undefined ? { after_scenario: intent.after_scenario } : {}),
      ...(intent.record ? { record: intent.record } : {}),
      ...(intent.record_after_fail_ms !== undefined
        ? { record_after_fail_ms: intent.record_after_fail_ms }
        : {}),
      ...(intent.record_events ? { record_events: true } : {}),
      ...(intent.record_can ? { record_can: true } : {}),
      ...(intent.can_max_bytes !== undefined ? { can_max_bytes: intent.can_max_bytes } : {}),
      ...(intent.variant !== undefined ? { variant: intent.variant } : {}),
      ...(intent.params ? { params: intent.params } : {}),
      ...(intent.speed !== undefined ? { speed: intent.speed } : {}),
      ...(intent.start_paused ? { start_paused: true } : {}),
      ...(intent.stop_at_ms !== undefined ? { stop_at_ms: intent.stop_at_ms } : {}),
      ...(intent.late_tolerance_ms !== undefined
        ? { late_tolerance_ms: intent.late_tolerance_ms }
        : {}),
      ...(intent.strict ? { strict: true } : {}),
      ...(intent.connect ? { connect: intent.connect } : {}),
      ...(intent.time_policy !== undefined ? { time_policy: intent.time_policy } : {}),
    };
  }

  /** The body of api/check for a text: the server takes only the configuration (`variant`, `strict`), not a run's choices. */
  private textRequestOf(
    intent: Intent,
    fileOption: string | undefined,
    text: string,
  ): CheckTextRequest | ActionError {
    const file = fileOption ?? this.src.initialFile();
    if (file === null) return noFileError();
    const unknown = Object.keys(intent).filter((k) => !TEXT_INTENT_FIELDS.has(k));
    if (unknown.length > 0) {
      return new ActionError(
        'unknown-field',
        `the intent of a check of a text has ${unknown.join(', ')}, which it does not take: a text is checked as the configuration, so the fields are ${[...TEXT_INTENT_FIELDS].join(', ')}`,
        'refused',
      );
    }
    return {
      file,
      text,
      ...(intent.vehicle_sil_run_request
        ? { vehicle_sil_run_request: intent.vehicle_sil_run_request }
        : {}),
      ...(intent.variant !== undefined ? { variant: intent.variant } : {}),
      ...(intent.strict ? { strict: true } : {}),
    };
  }

  /** What the client refuses before it sends a start: the connection, and a start of this page still on its way. */
  private refusalOfStart(): ActionError | null {
    const link = linkOf(this.src.snapshot());
    if (link === 'rejected' || link === 'incompatible') {
      const why = this.src.controls().start.reason;
      return new ActionError(link, why?.message ?? link, 'refused');
    }
    return this.activeStart !== null || this.busyValue.get().has('start')
      ? new ActionError(
          'busy',
          'the previous start has not been answered yet: wait for it',
          'refused',
        )
      : null;
  }

  private timeoutDelayMs(budgetMs = this.src.answerTimeoutMs): number {
    return Math.min(Math.max(0, budgetMs), TIMER_MAX_MS);
  }

  private snapshotTarget(): RunTarget | null {
    const current = this.src.low.session.currentTarget();
    return current ? { ...current } : null;
  }

  /**
   * Waits while `link === 'connecting'` (bounded by `timeoutMs ?? answerTimeoutMs`).
   * Resolves once `link !== 'connecting'` (or `extraDone()` holds), and never hangs on WS close,
   * auth rejection, protocol mismatch, signal abort, timeout, or `dispose()`.
   * When `entryTarget` is non-null, rejects with `session-changed`/`refused` if the observed run
   * target changed before sync completed (unless the link ended `rejected` or `incompatible`).
   */
  waitForSync(
    opLabel: string,
    recordOnFailure = true,
    extraDone?: () => boolean,
    signal?: AbortSignalLike,
    timeoutMs?: number,
    entryTarget: RunTarget | null = this.snapshotTarget(),
  ): Promise<WaitSyncResult> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', `the client was closed before ${opLabel} was sent`, 'refused'),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        abortedActionError(signal, `${opLabel} was aborted before it was sent`, 'refused'),
      );
    }
    const isDone = () => linkOf(this.src.snapshot()) !== 'connecting' || (extraDone?.() ?? false);
    if (isDone()) {
      const pin = readSessionSyncedPin(this.src.low.session);
      const link = linkOf(this.src.snapshot());
      return Promise.resolve({
        pinned: entryTarget !== null || link === 'online' || pin.synced,
        target: entryTarget ?? this.snapshotTarget(),
        instance: entryTarget?.instance ?? pin.instance,
      });
    }

    const budgetMs = timeoutMs ?? this.src.answerTimeoutMs;
    return new Promise<WaitSyncResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined = undefined;
      const unsubscribes: (() => void)[] = [];
      const cleanup = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        timer = undefined;
        this.syncCancelers.delete(onDispose);
        try {
          signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        const offs = unsubscribes.splice(0, unsubscribes.length);
        for (const off of offs) off();
        return true;
      };
      const onDispose = () => {
        if (cleanup()) {
          reject(
            new ActionError(
              'closed',
              `the client was closed before ${opLabel} was sent`,
              'refused',
            ),
          );
        }
      };
      const onAbort = () => {
        if (cleanup()) {
          reject(
            abortedActionError(signal, `${opLabel} was aborted before it was sent`, 'refused'),
          );
        }
      };
      const finishReady = () => {
        const link = linkOf(this.src.snapshot());
        const currentTarget = this.snapshotTarget();
        const currentInstance = this.src.low.session.currentInstance();
        const pin = readSessionSyncedPin(this.src.low.session);
        const syncedTarget = pin.target
          ? { instance: pin.target.instance, run_id: pin.target.run_id }
          : null;
        const syncedInstance = pin.instance;
        const syncedNow = link === 'online' || pin.synced;
        if (
          link !== 'rejected' &&
          link !== 'incompatible' &&
          ((entryTarget !== null && !sameOptionalRunTarget(entryTarget, currentTarget)) ||
            (entryTarget === null &&
              syncedNow &&
              (!sameOptionalRunTarget(syncedTarget, currentTarget) ||
                (syncedInstance !== null && currentInstance !== syncedInstance))))
        ) {
          const err = new ActionError(
            'session-changed',
            `the target run changed before ${opLabel} was sent`,
            'refused',
          );
          reject(recordOnFailure ? this.record(err) : err);
          return;
        }
        resolve({
          pinned: entryTarget !== null || syncedNow,
          target: entryTarget ?? (syncedNow ? syncedTarget : null),
          instance: entryTarget?.instance ?? (syncedNow ? syncedInstance : null),
        });
      };
      const check = () => {
        if (this.disposed) {
          onDispose();
          return;
        }
        if (signal?.aborted) {
          onAbort();
          return;
        }
        if (isDone() && cleanup()) {
          finishReady();
        }
      };

      // Attach caller abort listener FIRST before registering syncCancelers, watchSources, or timer.
      try {
        signal?.addEventListener('abort', onAbort, { once: true });
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(err);
        }
        return;
      }
      if (settled) {
        try {
          signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        return;
      }
      if (this.disposed) {
        settled = true;
        try {
          signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        reject(
          new ActionError('closed', `the client was closed before ${opLabel} was sent`, 'refused'),
        );
        return;
      }
      if (signal?.aborted) {
        settled = true;
        try {
          signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        reject(abortedActionError(signal, `${opLabel} was aborted before it was sent`, 'refused'));
        return;
      }
      if (isDone()) {
        settled = true;
        try {
          signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        finishReady();
        return;
      }

      this.syncCancelers.add(onDispose);
      const watchSources: Readable<unknown>[] = [
        this.src.low.connection.state,
        this.src.low.connection.failures,
        this.src.low.connection.lastClose,
        this.src.low.session.rejected,
        this.src.low.session.incompatible,
        this.src.low.session.ready,
        this.src.low.run.starting,
      ];
      for (const source of watchSources) {
        unsubscribes.push(source.subscribe(check));
      }
      if (settled) {
        const offs = unsubscribes.splice(0, unsubscribes.length);
        for (const off of offs) off();
        return;
      }
      timer = setTimeout(() => {
        if (cleanup()) {
          const error = new ActionError(
            'timeout',
            `initial WebSocket sync did not complete within ${budgetMs / 1000} s before ${opLabel}: try again once status.link is online`,
            'refused',
          );
          reject(recordOnFailure ? this.record(error) : error);
        }
      }, this.timeoutDelayMs(budgetMs));
      check();
    });
  }

  private needsSyncForStop(): boolean {
    return !this.hasUnobservedStart() && linkOf(this.src.snapshot()) === 'connecting';
  }

  private isObservedControllableTarget(target: RunTarget): boolean {
    const current = this.src.low.session.currentTarget();
    if (!sameRunTarget(target, current)) return false;
    const session = this.src.low.session.session.get();
    if (!session || session.id !== target.run_id) return false;
    // Active controllable states include starting, waiting, running, paused, AND stopping.
    return isRunActive(session) && session.result === null;
  }

  private isStoppable(s: Snapshot): boolean {
    const run = runOf(s);
    const live =
      isRunActive(s.session) && s.session?.result === null && run !== 'ended' && run !== 'crashed';
    return (
      live || run === 'stopping' || s.allowed?.stop.ok === true || s.allowed?.force.ok === true
    );
  }

  private refusalBeforeStop(
    s: Snapshot,
    opLabel: 'stop' | 'force_stop',
    explicitTarget?: RunTarget,
  ): ActionError | null {
    if (this.disposed) {
      return new ActionError(
        'closed',
        `the client was closed before ${opLabel} was sent`,
        'refused',
      );
    }
    const link = linkOf(s);
    if (link === 'rejected' || link === 'incompatible') {
      const why = linkProblem(s);
      return new ActionError(link, why?.message ?? link, 'refused');
    }
    if (explicitTarget && this.isObservedControllableTarget(explicitTarget)) {
      return null;
    }
    if (link === 'offline' && this.src.low.session.currentInstance() === null) {
      const why = linkProblem(s);
      return new ActionError('offline', why?.message ?? 'offline', 'refused');
    }
    const currentTarget = this.src.low.session.currentTarget();
    const hasObservedCurrent =
      currentTarget !== null && this.isObservedControllableTarget(currentTarget);
    if (!hasObservedCurrent && s.allowed?.start.reason === 'starting') {
      return new ActionError('starting', 'wait until the new run can be identified', 'refused');
    }
    if (!this.isStoppable(s)) {
      const message =
        s.allowed?.stop.reason === 'not-running' && s.allowed.stop.message
          ? s.allowed.stop.message
          : 'no run is going: there is nothing to stop';
      return new ActionError('not-running', message, 'refused');
    }
    if (currentTarget === null) {
      return new ActionError('not-running', 'no run is going: there is nothing to stop', 'refused');
    }
    return null;
  }

  stop(options?: TimeActionOptions): Promise<void> {
    return this.executeStop('stop', false, options);
  }

  forceStop(options?: TimeActionOptions): Promise<void> {
    return this.executeStop('force_stop', true, options);
  }

  private executeStop(
    opLabel: 'stop' | 'force_stop',
    force: boolean,
    rawOptions?: TimeActionOptions,
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', `the client was closed before ${opLabel} was sent`, 'refused'),
      );
    }
    const validated = validateTimeActionOptions(rawOptions);
    if (validated instanceof ActionError) return this.fail(validated);
    const signal = validated.signal;
    if (signal?.aborted) {
      return Promise.reject(
        abortedActionError(signal, `${opLabel} was aborted before it was sent`, 'refused'),
      );
    }
    if (validated.target === null) {
      const currentTarget = this.src.low.session.currentTarget();
      return this.fail(
        currentTarget !== null
          ? new ActionError('session-changed', 'the confirmed run has changed', 'refused')
          : new ActionError('not-running', 'no run is going: there is nothing to stop', 'refused'),
      );
    }
    const deadline =
      validated.timeoutMs !== undefined ? Date.now() + validated.timeoutMs : undefined;
    const explicitTarget = validated.target
      ? { instance: validated.target.instance, run_id: validated.target.run_id }
      : undefined;
    const observedExplicit =
      explicitTarget !== undefined && this.isObservedControllableTarget(explicitTarget);

    // Explicit stop/forceStop on an already-observed controllable T works immediately, even while start Ack is pending.
    if (observedExplicit) {
      return this.stopReady(opLabel, force, explicitTarget, signal, deadline);
    }
    // Never reserve an untargeted stop/forceStop onto a pending start whose target T is not yet observed.
    if (!explicitTarget && this.hasUnobservedStart()) {
      return this.fail(
        new ActionError('starting', 'wait until the new run can be identified', 'refused'),
      );
    }
    if (this.needsSyncForStop()) {
      const callStartEpoch = this.startEpoch;
      const entryTarget = explicitTarget ?? this.snapshotTarget();
      const entryKey = entryTarget ? JSON.stringify(entryTarget) : null;
      const canCoalesce =
        !explicitTarget && signal === undefined && validated.timeoutMs === undefined;
      const existingSync = force ? this.syncingForceStop : this.syncingStop;
      if (
        canCoalesce &&
        existingSync &&
        existingSync.startEpoch === callStartEpoch &&
        existingSync.entryKey === entryKey
      ) {
        return existingSync.promise;
      }
      const pending = this.waitForSync(
        opLabel,
        true,
        undefined,
        signal,
        validated.timeoutMs,
        entryTarget,
      ).then(
        (sync) => {
          if (force) {
            if (this.syncingForceStop?.promise === pending) this.syncingForceStop = null;
          } else {
            if (this.syncingStop?.promise === pending) this.syncingStop = null;
          }
          if (this.disposed) {
            return Promise.reject(
              new ActionError(
                'closed',
                `the client was closed before ${opLabel} was sent`,
                'refused',
              ),
            );
          }
          if (signal?.aborted) {
            return Promise.reject(
              abortedActionError(signal, `${opLabel} was aborted before it was sent`, 'refused'),
            );
          }
          if (deadline !== undefined && Date.now() >= deadline) {
            return this.fail(
              new ActionError('timeout', `${opLabel} timed out before it was sent`, 'refused'),
            );
          }
          const postSyncSnapshot = this.src.snapshot();
          const postSyncLink = linkOf(postSyncSnapshot);
          if (postSyncLink === 'rejected' || postSyncLink === 'incompatible') {
            const why = linkProblem(postSyncSnapshot);
            return this.fail(
              new ActionError(postSyncLink, why?.message ?? postSyncLink, 'refused'),
            );
          }
          if (!explicitTarget && this.startEpoch !== callStartEpoch) {
            return this.fail(
              new ActionError(
                'not-running',
                `no run was running when ${opLabel} was requested (a later start is not stopped)`,
                'refused',
              ),
            );
          }
          const pinnedTarget = explicitTarget ?? sync.target;
          if (
            !explicitTarget &&
            sync.pinned &&
            pinnedTarget === null &&
            this.snapshotTarget() !== null
          ) {
            return this.fail(
              new ActionError('session-changed', 'the confirmed run has changed', 'refused'),
            );
          }
          return this.stopReady(opLabel, force, pinnedTarget ?? undefined, signal, deadline);
        },
        (error: unknown) => {
          if (force) {
            if (this.syncingForceStop?.promise === pending) this.syncingForceStop = null;
          } else {
            if (this.syncingStop?.promise === pending) this.syncingStop = null;
          }
          throw error;
        },
      );
      if (canCoalesce) {
        const record = { promise: pending, startEpoch: callStartEpoch, entryKey };
        if (force) this.syncingForceStop = record;
        else this.syncingStop = record;
      }
      return pending;
    }
    return this.stopReady(opLabel, force, explicitTarget, signal, deadline);
  }

  private stopReady(
    opLabel: 'stop' | 'force_stop',
    force: boolean,
    target: RunTarget | undefined,
    signal: AbortSignalLike | undefined,
    deadline: number | undefined,
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', `the client was closed before ${opLabel} was sent`, 'refused'),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        abortedActionError(signal, `${opLabel} was aborted before it was sent`, 'refused'),
      );
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      return this.fail(
        new ActionError('timeout', `${opLabel} timed out before it was sent`, 'refused'),
      );
    }
    const observedExplicit = target !== undefined && this.isObservedControllableTarget(target);
    if (!target && this.hasUnobservedStart()) {
      return this.fail(
        new ActionError('starting', 'wait until the new run can be identified', 'refused'),
      );
    }
    if (target && !observedExplicit) {
      const current = this.src.low.session.currentTarget();
      if (!sameRunTarget(current, target)) {
        return this.fail(
          new ActionError('session-changed', 'the confirmed run has changed', 'refused'),
        );
      }
      return this.fail(
        new ActionError('not-running', 'no run is going: there is nothing to stop', 'refused'),
      );
    }
    const refusal = this.refusalBeforeStop(this.src.snapshot(), opLabel, target);
    if (refusal) return refusal.code === 'closed' ? Promise.reject(refusal) : this.fail(refusal);
    const remainingMs = deadline !== undefined ? Math.max(1, deadline - Date.now()) : undefined;
    return this.once(opLabel, force, target, signal, remainingMs);
  }

  /** Whether a standalone time-advance command (`step`, `run_until`, or `resume`) is currently in flight. */
  hasActiveTimeAdvance(): boolean {
    return (
      this.hasActiveTimeOp('step') ||
      this.hasActiveTimeOp('run_until') ||
      this.hasActiveTimeOp('resume')
    );
  }

  /** Pending stop only affects controls of the run it was sent for. */
  busyForCurrent(): ReadonlySet<OperationName> {
    const busy = new Set(this.busyValue.get());
    const key = this.stopKey();
    for (const name of ['stop', 'force_stop'] as const) {
      if (this.inFlight.get(name)?.key !== key) busy.delete(name);
    }
    return busy;
  }

  private stopKey(): object | string {
    return this.src.captureStop().key;
  }

  /** Repeated requests for the same run share one operation, while honoring per-caller signal/timeoutMs. */
  private once(
    name: 'stop' | 'force_stop',
    force: boolean,
    explicitTarget?: RunTarget,
    signal?: AbortSignalLike,
    timeoutMs?: number,
  ): Promise<void> {
    const capture = this.src.captureStop(explicitTarget);
    const key = capture.key;
    const running = this.inFlight.get(name);
    if (running?.key === key) {
      return running.addWaiter(signal, timeoutMs);
    }
    this.failureValue.set(null);
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', `the client was closed before ${name} was sent`, 'refused'),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        abortedActionError(signal, `${name} was aborted before it was sent`, 'refused'),
      );
    }

    let resolveBase!: () => void;
    let rejectBase!: (reason: unknown) => void;
    const basePromise = new Promise<void>((ok, fail) => {
      resolveBase = ok;
      rejectBase = fail;
    });
    // Prevent unhandled rejection if all waiters leave before base settles.
    basePromise.catch(() => undefined);

    let finished = false;
    let handedOff = false;
    const reqAc = new AbortController();
    let activeWaiters = 0;

    const finishEntry = () => {
      if (this.inFlight.get(name) === entry) {
        this.inFlight.delete(name);
        this.setBusy(name, false);
      }
    };

    const addWaiter = (
      waiterSignal: AbortSignalLike | undefined,
      waiterTimeoutMs: number | undefined,
    ): Promise<void> => {
      if (waiterSignal?.aborted) {
        return Promise.reject(
          abortedActionError(
            waiterSignal,
            `${name} was aborted before it was sent`,
            handedOff ? 'unknown' : 'refused',
          ),
        );
      }
      if (waiterSignal === undefined && waiterTimeoutMs === undefined) {
        activeWaiters += 1;
        return basePromise.finally(() => {
          activeWaiters -= 1;
        });
      }
      activeWaiters += 1;
      return new Promise<void>((resolve, reject) => {
        let waiterDone = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const leave = () => {
          if (waiterDone) return false;
          waiterDone = true;
          clearTimeout(timer);
          timer = undefined;
          if (waiterSignal) {
            try {
              waiterSignal.removeEventListener('abort', onAbort);
            } catch {
              // Ignore removeEventListener errors during cleanup.
            }
          }
          activeWaiters -= 1;
          if (activeWaiters <= 0 && !finished) {
            finished = true;
            finishEntry();
            try {
              reqAc.abort(new Error(`${name} cancelled`));
            } catch {
              // Ignore abort hook errors.
            }
          }
          return true;
        };
        const onAbort = () => {
          if (leave()) {
            reject(
              abortedActionError(
                waiterSignal,
                handedOff
                  ? `${name} was aborted after being sent`
                  : `${name} was aborted before it was sent`,
                handedOff ? 'unknown' : 'refused',
              ),
            );
          }
        };
        try {
          waiterSignal?.addEventListener('abort', onAbort, { once: true });
        } catch (err) {
          leave();
          reject(err);
          return;
        }
        if (waiterDone) return;
        if (waiterSignal?.aborted) {
          onAbort();
          return;
        }
        if (waiterTimeoutMs !== undefined) {
          timer = setTimeout(() => {
            if (leave()) {
              reject(
                this.record(
                  new ActionError(
                    'timeout',
                    `${name} did not complete within ${waiterTimeoutMs / 1000} s: look at status before you send it again`,
                    handedOff ? 'unknown' : 'refused',
                  ),
                ),
              );
            }
          }, this.timeoutDelayMs(waiterTimeoutMs));
        }
        basePromise.then(
          () => {
            if (leave()) resolve();
          },
          (err: unknown) => {
            if (leave()) reject(err);
          },
        );
      });
    };

    const entry: StopInFlightEntry = {
      key,
      promise: basePromise,
      isHandedOff: () => handedOff,
      addWaiter,
      cancel: () => {
        if (finished) return;
        finished = true;
        finishEntry();
        try {
          reqAc.abort(new Error('the client was closed'));
        } catch {
          // Ignore transport abort hook errors during dispose.
        }
        if (handedOff) {
          rejectBase(
            this.record(
              new ActionError('closed', `the client was closed before ${name} was done`, 'unknown'),
            ),
          );
        } else {
          rejectBase(
            new ActionError('closed', `the client was closed before ${name} was sent`, 'refused'),
          );
        }
      },
    };
    this.inFlight.set(name, entry);
    // Attach the first caller's signal/timeout BEFORE physical send so synchronous abort inside
    // signal.addEventListener prevents any physical HTTP dispatch.
    const callerPromise = addWaiter(signal, timeoutMs);
    if (finished || this.disposed) {
      return callerPromise;
    }
    const operation = capture.send(
      force,
      () => {
        if (this.disposed || finished) return false;
        if (this.src.low.session.rejected.get()) {
          finished = true;
          finishEntry();
          const why = linkProblem(this.src.snapshot());
          rejectBase(
            this.record(new ActionError('rejected', why?.message ?? 'rejected', 'refused')),
          );
          return false;
        }
        if (this.src.low.session.incompatible.get()) {
          finished = true;
          finishEntry();
          const why = linkProblem(this.src.snapshot());
          rejectBase(
            this.record(new ActionError('incompatible', why?.message ?? 'incompatible', 'refused')),
          );
          return false;
        }
        if (
          capture.target !== null &&
          !sameRunTarget(this.src.low.session.currentTarget(), capture.target)
        ) {
          finished = true;
          finishEntry();
          rejectBase(
            this.record(
              new ActionError('session-changed', 'the confirmed run has changed', 'refused'),
            ),
          );
          return false;
        }
        return true;
      },
      () => {
        handedOff = true;
      },
      { signal: reqAc.signal },
    );
    if (!finished) {
      if (this.busyValue.get().has(name)) this.busyValue.set(new Set(this.busyValue.get()));
      else this.setBusy(name, true);
    }
    operation.then(
      () => {
        if (finished) return;
        finished = true;
        finishEntry();
        resolveBase();
      },
      (error: unknown) => {
        if (finished) return;
        finished = true;
        finishEntry();
        rejectBase(this.record(actionError(error)));
      },
    );
    return callerPromise;
  }

  // --- time (Candidate 1: POST /api/time with wait: true + if_time_epoch CAS) --------------------

  pause(options?: TimeActionOptions): Promise<void> {
    const validated = validateTimeActionOptions(options);
    if (validated instanceof ActionError) return this.fail(validated);
    return this.executeTime<void>('pause', { command: 'pause' }, validated);
  }

  resume(options?: TimeActionOptions): Promise<void> {
    const validated = validateTimeActionOptions(options);
    if (validated instanceof ActionError) return this.fail(validated);
    return this.executeTime<void>('resume', { command: 'resume' }, validated);
  }

  step(ms: number, options?: TimeActionOptions): Promise<StepWindow> {
    if (!Number.isFinite(ms) || ms <= 0) {
      return this.fail(
        new ActionError(
          'invalid-argument',
          'step needs a number of milliseconds greater than 0',
          'refused',
        ),
      );
    }
    const validated = validateTimeActionOptions(options);
    if (validated instanceof ActionError) return this.fail(validated);
    return this.executeTime<StepWindow>('step', { command: 'step', ms }, validated);
  }

  runUntil(atMs: number, options?: TimeActionOptions): Promise<StepWindow> {
    const checked = validateRunUntilMs(atMs, this.src.low.limits.get().step_ms_max);
    if (!checked.ok) {
      return this.fail(new ActionError('invalid-argument', checked.message, 'refused'));
    }
    const validated = validateTimeActionOptions(options);
    if (validated instanceof ActionError) return this.fail(validated);
    return this.executeTime<StepWindow>(
      'run_until',
      { command: 'run_until', at_ms: checked.value },
      validated,
    );
  }

  setSpeed(value: number | 'max', options?: TimeActionOptions): Promise<void> {
    if (value !== 'max' && !(Number.isFinite(value) && value > 0)) {
      return this.fail(
        new ActionError(
          'invalid-argument',
          "the speed is a number greater than 0, or 'max'",
          'refused',
        ),
      );
    }
    const validated = validateTimeActionOptions(options);
    if (validated instanceof ActionError) return this.fail(validated);
    return this.executeTime<void>('speed', { command: 'speed', value }, validated);
  }

  private executeTime<R>(
    op: TimeOperation,
    baseBody: Record<string, unknown>,
    options: TimeActionOptions,
  ): Promise<R> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', `the client was closed before ${op} was sent`, 'refused'),
      );
    }
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(
        abortedActionError(signal, `${op} was aborted before it was sent`, 'refused'),
      );
    }
    // Fix observed target by value at operation entry (before any async wait) so a target switch
    // while waiting for sync never retargets this operation to another Run.
    const entryTarget = this.snapshotTarget();
    const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;
    const currentLink = linkOf(this.src.snapshot());

    if (currentLink === 'connecting' && options.target !== null) {
      return this.waitForSync(op, true, undefined, signal, options.timeoutMs, entryTarget).then(
        (sync) => this.executeTimeReady<R>(op, baseBody, options, sync, deadline),
      );
    }
    return this.executeTimeReady<R>(
      op,
      baseBody,
      options,
      { pinned: entryTarget !== null || currentLink === 'online', target: entryTarget },
      deadline,
    );
  }

  private executeTimeReady<R>(
    op: TimeOperation,
    baseBody: Record<string, unknown>,
    options: TimeActionOptions,
    syncPin: WaitSyncResult,
    deadline: number | undefined,
  ): Promise<R> {
    const signal = options.signal;
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', `the client was closed before ${op} was sent`, 'refused'),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        abortedActionError(signal, `${op} was aborted before it was sent`, 'refused'),
      );
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      return this.fail(new ActionError('timeout', `${op} timed out before it was sent`, 'refused'));
    }

    const currentTarget = this.src.low.session.currentTarget();
    const snapshot = this.src.snapshot();
    const link = linkOf(snapshot);

    if (link === 'rejected' || link === 'incompatible') {
      const why = this.src.controls()[op].reason;
      return this.fail(new ActionError(why?.code ?? link, why?.message ?? link, 'refused'));
    }
    if (link === 'offline') {
      const why = linkProblem(snapshot);
      return this.fail(new ActionError('offline', why?.message ?? 'offline', 'refused'));
    }
    if (
      this.busyValue.get().has(op) ||
      ((op === 'step' || op === 'run_until') &&
        (this.busyValue.get().has('step') || this.busyValue.get().has('run_until')))
    ) {
      return this.fail(
        new ActionError(
          'busy',
          `the previous ${op} has not been answered yet: wait for it`,
          'refused',
        ),
      );
    }
    if (
      (op === 'step' || op === 'run_until' || op === 'resume') &&
      clientVariableBinder(this.src.low)?.isCompoundStepActive(
        options.target !== undefined ? options.target : currentTarget,
      )
    ) {
      return this.fail(
        new ActionError(
          'busy',
          'a step-and-read operation is in progress: wait until it finishes before advancing time',
          'refused',
        ),
      );
    }
    if (options.target === null) {
      return this.fail(
        currentTarget !== null
          ? new ActionError('session-changed', 'the displayed run has changed', 'refused')
          : new ActionError('not-running', 'there is no identified run', 'refused'),
      );
    }
    if (options.target !== undefined && !sameRunTarget(options.target, currentTarget)) {
      return this.fail(
        new ActionError('session-changed', 'the displayed run has changed', 'refused'),
      );
    }
    if (syncPin.pinned && !sameOptionalRunTarget(syncPin.target, currentTarget)) {
      return this.fail(
        new ActionError(
          'session-changed',
          'the target run changed before the command was sent',
          'refused',
        ),
      );
    }
    if (!currentTarget) {
      return this.fail(new ActionError('not-running', 'there is no identified run', 'refused'));
    }

    // Fix T = (instance, run_id) by value and capture WS connection epoch L.
    const T: RunTarget = { instance: currentTarget.instance, run_id: currentTarget.run_id };
    const L = this.currentLinkEpoch();
    const session = this.src.low.session.session.get();
    if (!session || !isRunActive(session) || session.id !== T.run_id || session.result !== null) {
      return this.fail(
        new ActionError('not-running', 'no run is going: start one first', 'refused'),
      );
    }
    if (this.src.low.connection.state.get() !== 'open') {
      return this.fail(
        new ActionError('offline', 'the connection to the GUI server is not open', 'refused'),
      );
    }

    const state = session.launcherState;

    // resume(): no-op if already paused === false and running (not stopping, not pre-run),
    // UNLESS an internal send gate (e.g. Step-0 guarded auto-resume) refuses because initial hold ended.
    // pause(): NEVER elided even when paused === true (§4.1).
    const earlySendGate = (
      options as TimeActionOptions & { [timeSendGate]?: () => ActionError | null }
    )[timeSendGate];
    if (earlySendGate) {
      const gateErr = earlySendGate();
      if (gateErr) {
        return gateErr.code === 'closed' || gateErr.code === 'aborted'
          ? Promise.reject(gateErr)
          : this.fail(gateErr);
      }
    }
    if (op === 'resume') {
      const runState = runOf(snapshot);
      if (
        state?.paused === false &&
        runState === 'running' &&
        (state.stop?.requests ?? 0) === 0 &&
        session.stopRequests === 0 &&
        !this.isStopConfirmed()
      ) {
        return Promise.resolve(undefined as R);
      }
    }

    // step / runUntil: capture real stop point P = paused_at_ns (0n valid; null/undefined refused!)
    // and time_epoch E (missing refused!). NEVER synthesize from Watch display time.
    let fromNs: bigint | undefined;
    let startEpoch: number | undefined;
    let initialHold = false;
    if (op === 'step' || op === 'run_until') {
      if (!state || state.paused !== true) {
        return this.fail(
          new ActionError(
            'not-paused',
            `${op} requires the simulation to be paused at a confirmed stop point`,
            'refused',
          ),
        );
      }
      if (typeof state.paused_at_ns !== 'bigint') {
        return this.fail(
          new ActionError(
            'not-paused',
            `cannot ${op}: the paused stop point (paused_at_ns) is undetermined`,
            'refused',
          ),
        );
      }
      if (typeof state.time_epoch !== 'number' || !Number.isSafeInteger(state.time_epoch)) {
        return this.fail(
          new ActionError(
            'unsupported',
            `cannot ${op}: launcher state does not report a valid time_epoch`,
            'refused',
          ),
        );
      }
      fromNs = state.paused_at_ns;
      startEpoch = state.time_epoch;
      initialHold = state.holding === true;
    }

    const remainingBeforeSend =
      deadline !== undefined ? deadline - Date.now() : this.src.answerTimeoutMs;
    if (remainingBeforeSend <= 0) {
      return this.fail(new ActionError('timeout', `${op} timed out before it was sent`, 'refused'));
    }
    const serverWaitTimeoutMs = Math.min(
      SERVER_TIME_WAIT_TIMEOUT_MAX_MS,
      Math.max(1, Math.floor(remainingBeforeSend)),
    );
    const body: Record<string, unknown> = {
      ...baseBody,
      run_id: T.run_id,
      instance: T.instance,
      wait: true,
      wait_timeout_ms: serverWaitTimeoutMs,
      ...(startEpoch !== undefined ? { if_time_epoch: startEpoch } : {}),
    };

    // Set busy BEFORE clearing failure so a synchronous status subscriber firing on `problem === null`
    // cannot dispatch a second concurrent time operation.
    this.setBusy(op, true);
    if (!this.disposed) this.failureValue.set(null);

    // FINAL SYNCHRONOUS PRE-SEND RE-CHECK: zero awaits or callbacks between here and src.http().
    const preSendFailure = this.preSendTimeCheck(op, T, L, signal, deadline, fromNs, startEpoch);
    if (preSendFailure) {
      this.setBusy(op, this.hasActiveTimeOp(op));
      return preSendFailure.code === 'closed' || preSendFailure.code === 'aborted'
        ? Promise.reject(preSendFailure)
        : this.fail(preSendFailure);
    }

    return new Promise<R>((resolve, reject) => {
      let settled = false;
      let handedOff = false;
      let decision: TimeCommandDecision | null = null;
      let expectedEpoch: number | undefined;
      let targetMs = 0;
      let targetNs = 0n;
      const bufferedStates: StateReport[] = [];
      const reqAc = new AbortController();
      let acceptTimer: ReturnType<typeof setTimeout> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const unsubscribes: (() => void)[] = [];

      const activeEntry: ActiveTimeOp = {
        op,
        stage: 'sent',
        cancel: (err, report = true) => finishErr(err, report),
        cancelOnClose: () =>
          finishErr(
            new ActionError(
              'closed',
              handedOff
                ? `the client was closed before ${op} was done`
                : `the client was closed before ${op} was sent`,
              handedOff ? 'unknown' : 'refused',
            ),
            handedOff,
          ),
      };

      const cleanup = () => {
        clearTimeout(acceptTimer);
        acceptTimer = undefined;
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
        this.activeTimeOps.delete(activeEntry);
        try {
          signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        for (const off of unsubscribes) off();
        unsubscribes.length = 0;
        this.setBusy(op, this.hasActiveTimeOp(op));
      };

      const finishOk = (value: R) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const finishErr = (err: ActionError, report = true) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          reqAc.abort(err);
        } catch {
          // Ignore transport abort hook errors; public promise already settles cleanly.
        }
        if (report) this.record(err);
        reject(err);
      };

      const onAbort = () => {
        finishErr(
          abortedActionError(
            signal,
            handedOff
              ? `${op} was aborted after being sent`
              : `${op} was aborted before it was sent`,
            handedOff ? 'unknown' : 'refused',
          ),
          false,
        );
      };

      const evaluateStateReport = (st: StateReport) => {
        if (settled || !decision) return;
        const curSession = this.src.low.session.session.get();
        const curTarget = this.src.low.session.currentTarget();
        if (
          !sameRunTarget(curTarget, T) ||
          !curSession ||
          !isRunActive(curSession) ||
          curSession.id !== T.run_id ||
          curSession.result !== null
        ) {
          finishErr(
            new ActionError(
              'not-running',
              `the run ended (or another one began) before ${op} was done: look at status`,
              'unknown',
            ),
          );
          return;
        }

        if (op === 'pause') {
          if (expectedEpoch !== undefined) {
            if (st.time_epoch === undefined || st.time_epoch < expectedEpoch) return;
            if (st.time_epoch > expectedEpoch) {
              finishErr(
                new ActionError(
                  'interrupted',
                  `pause was superseded by a newer time_epoch (${st.time_epoch})`,
                  'unknown',
                ),
              );
              return;
            }
          }
          if (
            st.paused === true &&
            (typeof st.paused_at_ns === 'bigint' || PRE_STEP_PAUSE_PHASES.has(st.phase))
          ) {
            finishOk(undefined as R);
          }
          return;
        }

        if (op === 'resume') {
          if (expectedEpoch !== undefined) {
            if (st.time_epoch === undefined || st.time_epoch < expectedEpoch) return;
            if (st.time_epoch > expectedEpoch) {
              finishErr(
                new ActionError(
                  'interrupted',
                  `resume was superseded by a newer time_epoch (${st.time_epoch})`,
                  'unknown',
                ),
              );
              return;
            }
          }
          if (st.paused === false) {
            finishOk(undefined as R);
          }
          return;
        }

        if (op === 'step' || op === 'run_until') {
          if ((st.stop?.requests ?? 0) > 0 || curSession.stopRequests > 0) {
            finishErr(
              new ActionError(
                'interrupted',
                `${op} did not arrive: a stop was asked for`,
                'unknown',
              ),
              false,
            );
            return;
          }
          if (st.time_epoch === undefined || st.time_epoch < expectedEpoch!) return;
          if (st.time_epoch > expectedEpoch!) {
            finishErr(
              new ActionError(
                'interrupted',
                `${op} was superseded by time_epoch ${st.time_epoch} (expected ${expectedEpoch})`,
                'unknown',
              ),
            );
            return;
          }
          // Same epoch (E + 1): moving frames (paused === false, paused_at_ns === null, speed updates) keep waiting.
          if (st.paused === false) return;
          if (st.paused === true) {
            if (st.paused_at_ns === null) {
              // Transitional unsettled pause frame (e.g. run_until(0) clearing initial hold before
              // publishing settled paused_at_ns: 0n): keep waiting within deadline/epoch/run guards.
              return;
            }
            if (st.holding !== false) {
              finishErr(
                new ActionError(
                  'interrupted',
                  `${op} paused without confirmed holding === false (holding=${String(st.holding)})`,
                  'unknown',
                ),
              );
              return;
            }
            if (st.paused_at_ns !== targetNs) {
              finishErr(
                new ActionError(
                  'interrupted',
                  `${op} paused at ${String(st.paused_at_ns)} ns instead of target ${targetNs} ns`,
                  'unknown',
                ),
              );
              return;
            }
            const fromMs = Number(fromNs!) / 1e6;
            const win: StepWindow = {
              from_ms: fromMs,
              to_ms: targetMs,
              delta_ms: targetMs - fromMs,
              from_ns: fromNs!,
              to_ns: targetNs,
              initial_hold: initialHold,
            };
            finishOk(win as R);
          }
        }
      };

      const checkSessionAndLink = () => {
        if (settled) return;
        if (this.disposed) {
          finishErr(
            new ActionError('closed', `the client was closed before ${op} was done`, 'unknown'),
          );
          return;
        }
        if (op !== 'speed' && this.currentLinkEpoch() !== L) {
          finishErr(
            new ActionError(
              'offline',
              `the WebSocket connection dropped before ${op} completed: look at status and clock`,
              'unknown',
            ),
          );
          return;
        }
        const curSession = this.src.low.session.session.get();
        const curTarget = this.src.low.session.currentTarget();
        if (
          !sameRunTarget(curTarget, T) ||
          !curSession ||
          !isRunActive(curSession) ||
          curSession.id !== T.run_id ||
          curSession.result !== null
        ) {
          finishErr(
            new ActionError(
              'not-running',
              `the run ended (or another one began) before ${op} was done: look at status`,
              'unknown',
            ),
          );
          return;
        }
        if (
          (op === 'step' || op === 'run_until') &&
          activeEntry.stage === 'moving' &&
          (curSession.stopRequests > 0 || (curSession.launcherState?.stop?.requests ?? 0) > 0)
        ) {
          finishErr(
            new ActionError('interrupted', `${op} did not arrive: a stop was asked for`, 'unknown'),
            false,
          );
        }
      };

      // Attach caller abort listener FIRST (last possible user callback before send).
      try {
        signal?.addEventListener('abort', onAbort, { once: true });
      } catch (err) {
        if (!settled) {
          settled = true;
          this.setBusy(op, this.hasActiveTimeOp(op));
          reject(err);
        }
        return;
      }
      if (settled) {
        try {
          signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        return;
      }

      // FINAL SYNCHRONOUS PRE-SEND CHECK: zero user callbacks remain between here and src.http().
      const finalPreSendFailure =
        (options as TimeActionOptions & { [timeSendGate]?: () => ActionError | null })[
          timeSendGate
        ]?.() ?? this.preSendTimeCheck(op, T, L, signal, deadline, fromNs, startEpoch);
      if (finalPreSendFailure) {
        settled = true;
        try {
          signal?.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during pre-send refusal cleanup.
        }
        this.setBusy(op, this.hasActiveTimeOp(op));
        if (finalPreSendFailure.code !== 'closed' && finalPreSendFailure.code !== 'aborted') {
          this.record(finalPreSendFailure);
        }
        reject(finalPreSendFailure);
        return;
      }

      // Buffer WS `state` frames on (T, L) starting BEFORE physical POST /api/time send.
      this.activeTimeOps.add(activeEntry);
      if (op !== 'speed') {
        unsubscribes.push(
          this.src.low.session.onMessages((batch) => {
            if (settled) return;
            if (this.currentLinkEpoch() !== L) {
              checkSessionAndLink();
              return;
            }
            for (const msg of batch) {
              if (settled) break;
              if (msg.type === 'event' && msg.run_id === T.run_id && msg.event.event === 'state') {
                if (decision === null) {
                  bufferedStates.push(msg.event);
                } else {
                  evaluateStateReport(msg.event);
                }
              } else if (
                (msg.type === 'session' || msg.type === 'hello') &&
                msg.session !== null &&
                msg.session.id === T.run_id &&
                (msg.type === 'session' || msg.instance === T.instance) &&
                msg.session.launcher_state != null
              ) {
                if (decision === null) {
                  bufferedStates.push(msg.session.launcher_state);
                } else {
                  evaluateStateReport(msg.session.launcher_state);
                }
              }
            }
            checkSessionAndLink();
          }),
          this.src.low.session.session.subscribe(checkSessionAndLink),
        );
        if (this.src.connectionEpoch) {
          unsubscribes.push(this.src.connectionEpoch.subscribe(checkSessionAndLink));
        }
      } else {
        unsubscribes.push(this.src.low.session.session.subscribe(checkSessionAndLink));
      }

      if (deadline !== undefined) {
        const remaining = deadline - Date.now();
        deadlineTimer = setTimeout(() => {
          finishErr(
            new ActionError(
              'timeout',
              `${op} did not complete within ${options.timeoutMs! / 1000} s: look at status and clock before you send it again`,
              'unknown',
            ),
          );
        }, this.timeoutDelayMs(remaining));
      } else {
        // Without caller timeoutMs, bound HTTP acceptance (and pause/resume/speed completion) by answerTimeoutMs.
        // For step/run_until, this timer is cleared once decision.accepted === true (no 60s move cap!).
        acceptTimer = setTimeout(() => {
          finishErr(
            new ActionError(
              'no-answer',
              `the launcher did not answer ${op} within ${this.src.answerTimeoutMs / 1000} s: look at status and clock before you send it again`,
              'unknown',
            ),
          );
        }, this.timeoutDelayMs(this.src.answerTimeoutMs));
      }

      const httpTimeoutMs =
        deadline !== undefined
          ? Math.max(1, serverWaitTimeoutMs + 5_000)
          : Math.max(1, this.src.answerTimeoutMs + 5_000);

      // Physical HTTP send — handedOff flips only when the request leaves pre-send for fetch() / custom transport.
      const sendGate = (
        options as TimeActionOptions & { [timeSendGate]?: () => ActionError | null }
      )[timeSendGate];
      const req = attachRequestHooks(
        {
          method: 'POST',
          path: 'api/time',
          body,
          signal: reqAc.signal,
          timeoutMs: httpTimeoutMs,
        },
        {
          beforeDispatch: () => {
            if (settled) {
              return new ActionError('aborted', `${op} was aborted before it was sent`, 'refused');
            }
            return sendGate?.() ?? null;
          },
          onDispatch: () => {
            handedOff = true;
          },
        },
      );
      try {
        this.src.http(req, (outcome) => {
          if (settled) return;
          if (!outcome.ok) {
            finishErr(actionError(outcome.error));
            return;
          }
          let parsedDecision: TimeCommandDecision | undefined;
          try {
            const answer = readTimeResponse(outcome.body);
            parsedDecision = answer.decision;
          } catch {
            finishErr(
              new ActionError(
                'no-answer',
                `unreadable response from POST api/time for ${op}: look at status and clock`,
                'unknown',
              ),
            );
            return;
          }
          if (!parsedDecision) {
            finishErr(
              new ActionError(
                'no-answer',
                `server response for ${op} omitted decision: look at status and clock`,
                'unknown',
              ),
            );
            return;
          }
          if (!parsedDecision.accepted) {
            finishErr(
              new ActionError(
                parsedDecision.reason ?? 'refused',
                parsedDecision.message ?? `the launcher did not accept ${op}`,
                'refused',
              ),
            );
            return;
          }

          // Accepted!
          decision = parsedDecision;

          if (op === 'speed') {
            finishOk(undefined as R);
            return;
          }

          if (op === 'pause' || op === 'resume') {
            // This page's own accepted pause/resume interrupts any moving step/run_until without flashing a problem.
            this.interruptMoving(
              activeEntry,
              `${op} of this page came before it arrived`,
              false,
              parsedDecision.time_epoch,
            );
            expectedEpoch = parsedDecision.time_epoch;
            for (const buffered of bufferedStates) {
              evaluateStateReport(buffered);
              if (settled) return;
            }
            bufferedStates.length = 0;
            // If no new state arrived yet, check current launcherState ONLY when it already proves expectedEpoch.
            const curState = this.src.low.session.session.get()?.launcherState ?? null;
            if (curState && expectedEpoch !== undefined && curState.time_epoch === expectedEpoch) {
              evaluateStateReport(curState);
            }
            return;
          }

          // step / run_until acceptance checks: require time_epoch === E + 1 and integer at_ms >= 0.
          if (parsedDecision.time_epoch !== startEpoch! + 1) {
            finishErr(
              new ActionError(
                'interrupted',
                `expected time_epoch ${startEpoch! + 1} for ${op}, got ${String(parsedDecision.time_epoch)}`,
                'unknown',
              ),
            );
            return;
          }
          if (
            typeof parsedDecision.at_ms !== 'number' ||
            !Number.isSafeInteger(parsedDecision.at_ms) ||
            parsedDecision.at_ms < 0
          ) {
            finishErr(
              new ActionError(
                'no-answer',
                `the launcher accepted ${op} without a valid integer target time (at_ms)`,
                'unknown',
              ),
            );
            return;
          }

          // Clear acceptance-only timer: standalone moving step/runUntil has no 60s/answerTimeoutMs cap.
          clearTimeout(acceptTimer);
          acceptTimer = undefined;
          expectedEpoch = startEpoch! + 1;
          targetMs = parsedDecision.at_ms;
          targetNs = BigInt(targetMs) * 1_000_000n;
          activeEntry.expectedEpoch = expectedEpoch;
          activeEntry.stage = 'moving';

          // Replay buffered WS state frames in arrival order, then wait on live WS state frames.
          for (const buffered of bufferedStates) {
            evaluateStateReport(buffered);
            if (settled) return;
          }
          bufferedStates.length = 0;
          checkSessionAndLink();
        });
      } catch (err) {
        finishErr(actionError(err));
      }
    });
  }

  private preSendTimeCheck(
    op: TimeOperation,
    target: RunTarget,
    linkEpoch: number,
    signal: AbortSignalLike | undefined,
    deadline: number | undefined,
    fromNs: bigint | undefined,
    startEpoch: number | undefined,
  ): ActionError | null {
    if (this.disposed) {
      return new ActionError('closed', `the client was closed before ${op} was sent`, 'refused');
    }
    if (signal?.aborted) {
      return abortedActionError(signal, `${op} was aborted before it was sent`, 'refused');
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      return new ActionError('timeout', `${op} timed out before it was sent`, 'refused');
    }
    if (
      this.hasActiveTimeOp(op) ||
      ((op === 'step' || op === 'run_until') &&
        (this.hasActiveTimeOp('step') || this.hasActiveTimeOp('run_until')))
    ) {
      return new ActionError(
        'busy',
        `the previous ${op} has not been answered yet: wait for it`,
        'refused',
      );
    }
    if (
      (op === 'step' || op === 'run_until' || op === 'resume') &&
      clientVariableBinder(this.src.low)?.isCompoundStepActive(target)
    ) {
      return new ActionError(
        'busy',
        'a step-and-read operation is in progress: wait until it finishes before advancing time',
        'refused',
      );
    }
    if (!sameRunTarget(this.src.low.session.currentTarget(), target)) {
      return new ActionError(
        'session-changed',
        'the target run changed before the command was sent',
        'refused',
      );
    }
    if (this.currentLinkEpoch() !== linkEpoch || this.src.low.connection.state.get() !== 'open') {
      return new ActionError(
        'offline',
        'the WebSocket connection changed before sending',
        'refused',
      );
    }
    const curSession = this.src.low.session.session.get();
    if (
      !curSession ||
      !isRunActive(curSession) ||
      curSession.id !== target.run_id ||
      curSession.result !== null
    ) {
      return new ActionError('not-running', 'the run is no longer active', 'refused');
    }
    if (op === 'step' || op === 'run_until') {
      const st = curSession.launcherState;
      if (!st || st.paused !== true || st.paused_at_ns !== fromNs || st.time_epoch !== startEpoch) {
        return new ActionError(
          'epoch-mismatch',
          'the simulation pause state changed before the command was sent',
          'refused',
        );
      }
    }
    return null;
  }

  private hasActiveTimeOp(op: TimeOperation): boolean {
    for (const entry of this.activeTimeOps) {
      if (entry.op === op) return true;
    }
    return false;
  }

  private interruptMoving(
    keep: ActiveTimeOp | null,
    why: string,
    report = true,
    decisionEpoch?: number,
  ): void {
    for (const entry of [...this.activeTimeOps]) {
      if (entry === keep) {
        if (decisionEpoch === undefined) break;
        continue;
      }
      if (entry.stage !== 'moving') continue;
      if (
        decisionEpoch !== undefined &&
        entry.expectedEpoch !== undefined &&
        decisionEpoch <= entry.expectedEpoch
      ) {
        continue;
      }
      entry.cancel(
        new ActionError(
          'interrupted',
          `${entry.op} did not arrive: ${why}; read clock to see where the time is`,
          'unknown',
        ),
        report,
      );
    }
  }

  private setBusy(name: OperationName, on: boolean): void {
    const now = this.busyValue.get();
    if (now.has(name) === on) return;
    const next = new Set(now);
    if (on) next.add(name);
    else next.delete(name);
    this.busyValue.set(next);
  }

  // --- bookkeeping -------------------------------------------------------------------------------

  /** Keeps the error for `status.problem`. */
  record(error: ActionError): ActionError {
    this.failureValue.set({ error, run: this.src.run(), stamp: this.src.stamp() });
    return error;
  }

  private fail<R = void>(error: ActionError): Promise<R> {
    return Promise.reject(this.record(error));
  }

  /** Stops waiting (the client closes): immediately forbids new sends, settles all pending Promises once, and releases timers/listeners. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingStartNotify = null;
    const activeStart = this.activeStart;
    this.activeStart = null;
    activeStart?.cancel();
    for (const entry of [...this.checks]) {
      entry.cancelOnClose();
    }
    this.checks.length = 0;
    for (const cancel of [...this.syncCancelers]) cancel();
    this.syncCancelers.clear();
    for (const stop of this.stops) stop();
    this.stops.length = 0;
    for (const [, entry] of [...this.inFlight]) {
      entry.cancel();
    }
    this.inFlight.clear();
    for (const entry of [...this.activeTimeOps]) {
      entry.cancelOnClose();
    }
    this.activeTimeOps.clear();
  }
}
