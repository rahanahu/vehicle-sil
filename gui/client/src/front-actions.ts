// The Promise operations of the front door. Standalone time operations use Candidate 1
// (`POST /api/time` with `wait: true` and `if_time_epoch` CAS for advancing commands): the server
// allocates a non-colliding wire ID and returns the authoritative `decision: TimeCommandDecision`,
// while `pause`, `resume`, `step`, and `runUntil` confirm completion strictly via WS `state` on the
// same target `T = (instance, run_id)` and WebSocket connection epoch `L`.
import type { GuiClient } from './client';
import { HttpError, HttpTransport, errorMessage } from './http';
import type {
  AbortSignalLike,
  FrontControls,
  Intent,
  OperationName,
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
  readTimeResponse,
  type CheckResult,
  type CheckTextRequest,
  type ConfigText,
  type RunAck,
  type RunRequest,
  type SavedConfig,
  type ServerMessage,
  type StateReport,
  type TimeCommandDecision,
} from './protocol';
import { isAbortSignalLike, type OperationView } from './variables';
import { ErrorSink, Readable, Writable } from './values';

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
  startRun?(request: RunRequest, canSend?: () => boolean, onSend?: () => void): Promise<RunAck>;
  captureStop(target?: RunTarget | null): StopCapture;
  activeTarget?(): RunTarget | null;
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
}

/** Server 503 error codes guaranteed to be pre-send refusals (zero side effects). */
const PRE_SEND_503_CODES = new Set([
  'check-busy',
  'write-busy',
  'launcher-unusable',
  'too-many-connections',
  'codec-unavailable',
]);

/** Server maximum `wait_timeout_ms` for `POST /api/time` with `wait: true`. */
const SERVER_TIME_WAIT_TIMEOUT_MAX_MS = 60_000;

/** Pre-step phases in which `pause()` may resolve with `paused === true` and `paused_at_ns === null`. */
const PRE_STEP_PAUSE_PHASES = new Set(['checking', 'starting', 'waiting']);

/** Allowed option keys for `TimeActionOptions`. */
const TIME_ACTION_OPTION_FIELDS = new Set(['target', 'signal', 'timeoutMs']);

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

function extractNormalizedOperation(detail: unknown): OperationView | null {
  if (typeof detail !== 'object' || detail === null) return null;
  const rawOp = (detail as Record<string, unknown>)['operation'];
  if (typeof rawOp !== 'object' || rawOp === null) return null;
  const op = rawOp as Record<string, unknown>;
  if (typeof op['seq'] !== 'number' || typeof op['state'] !== 'string') return null;
  const rawPeers =
    typeof op['peers'] === 'object' && op['peers'] !== null
      ? (op['peers'] as Record<string, Record<string, unknown>>)
      : {};
  const peers: OperationView['peers'] = {};
  for (const [peerName, p] of Object.entries(rawPeers)) {
    if (typeof p !== 'object' || p === null) continue;
    peers[peerName] = {
      state: typeof p['state'] === 'string' ? p['state'] : 'unknown',
      appliedAtMs:
        typeof p['appliedAtMs'] === 'number'
          ? p['appliedAtMs']
          : typeof p['applied_at_ms'] === 'number'
            ? p['applied_at_ms']
            : null,
      late: Boolean(p['late']),
      reason: typeof p['reason'] === 'string' ? p['reason'] : null,
      appliedWrites:
        typeof p['appliedWrites'] === 'number'
          ? p['appliedWrites']
          : typeof p['applied_writes'] === 'number'
            ? p['applied_writes']
            : null,
      failedWrite:
        typeof p['failedWrite'] === 'number'
          ? p['failedWrite']
          : typeof p['failed_write'] === 'number'
            ? p['failed_write']
            : null,
    };
  }
  const session =
    typeof op['session'] === 'string'
      ? op['session']
      : typeof op['run_id'] === 'string'
        ? op['run_id']
        : typeof (detail as Record<string, unknown>)['run_id'] === 'string'
          ? ((detail as Record<string, unknown>)['run_id'] as string)
          : '';
  return {
    session,
    seq: op['seq'],
    state: op['state'],
    done: Boolean(op['done']),
    peers,
  };
}

/**
 * Turns what went wrong on the way to the server into an ActionError following §6 outcome precedence:
 * 1. `detail.mutated === true` -> `'unknown'` (even on HTTP 409; preserves `detail` and `operation`).
 * 2. `detail.mutated === false` + HTTP 4xx (or pre-send allowlisted 503) -> `'refused'` (never downgrades unconfirmed 5xx).
 * 3. Standard HTTP 4xx (without `mutated: true`) or pre-send allowlisted 503 -> `'refused'`.
 * 4. Network drop, abort, timeout, or 5xx -> `'unknown'`.
 */
export function actionError(error: unknown): ActionError {
  if (error instanceof ActionError) return error;
  if (isAbortDomError(error)) {
    const msg =
      error instanceof Error && error.message ? error.message : 'the operation was aborted';
    return new ActionError('aborted', msg, 'unknown');
  }
  if (error instanceof HttpError) {
    const detail = error.problem?.detail;
    const mutated =
      typeof detail === 'object' && detail !== null
        ? (detail as Record<string, unknown>)['mutated']
        : undefined;
    const operation = extractNormalizedOperation(detail);
    if (error.status === 0) {
      if (error.timedOut) {
        return new ActionError(
          'no-answer',
          `${error.message}: the server may have done it; look at status and clock before you send it again`,
          'unknown',
          [],
          detail,
          operation,
        );
      }
      if (error.statusText === 'aborted') {
        return new ActionError(
          'aborted',
          'the request was aborted',
          'unknown',
          [],
          detail,
          operation,
        );
      }
      return new ActionError(
        'network',
        `${error.message}: the request did not reach the server`,
        'unknown',
        [],
        detail,
        operation,
      );
    }
    const code = error.problem?.code ?? `http-${error.status}`;
    const findings = error.problem?.findings ?? [];
    let outcome: 'refused' | 'unknown';
    if (mutated === true) {
      outcome = 'unknown';
    } else if (error.status >= 400 && error.status < 500) {
      outcome = 'refused';
    } else if (error.status === 503) {
      if (mutated === false && (PRE_SEND_503_CODES.has(code) || code === 'shutting-down')) {
        outcome = 'refused';
      } else if (mutated === undefined && PRE_SEND_503_CODES.has(code)) {
        outcome = 'refused';
      } else {
        outcome = 'unknown';
      }
    } else {
      outcome = 'unknown';
    }
    return new ActionError(code, error.message, outcome, findings, detail, operation);
  }
  return new ActionError('failed', errorMessage(error), 'unknown');
}

interface ActiveTimeOp {
  readonly op: TimeOperation;
  stage: 'sent' | 'moving';
  expectedEpoch?: number;
  readonly cancel: (error: ActionError, report?: boolean) => void;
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
  callers: (AbortSignal | null)[];
  promise: Promise<CheckResult>;
  /** Settles after physical HTTP work (or skip) for this slot is done, so the next queued check can start. */
  done: Promise<void>;
  /** Registers an additional shared caller signal so aborting all callers while queued aborts immediately. */
  addCaller(signal: AbortSignal | null): Promise<CheckResult>;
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
    'no configuration file was given and the server has none to start with: pass { file } (a path from client.low.configs())',
    'refused',
  );

export interface StartedRun {
  readonly instance: string;
  readonly runId: string;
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

export class FrontActions {
  private readonly busyValue: Writable<ReadonlySet<OperationName>>;
  private readonly failureValue: Writable<Failure | null>;
  private readonly startedRunIdValue: Writable<StartedRun | null>;
  private readonly stopConfirmedForValue: Writable<string | null>;
  private readonly activeTimeOps = new Set<ActiveTimeOp>();
  private activeStart: { cancel: () => void } | null = null;
  private pendingStartNotify: (() => void) | null = null;
  private readonly inFlight = new Map<
    'stop' | 'force_stop',
    { key: object | string; promise: Promise<void>; cancel: () => void }
  >();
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
  readonly startedRunId: Readable<StartedRun | null>;
  readonly stopConfirmedFor: Readable<string | null>;

  constructor(private readonly src: ActionSources) {
    this.busyValue = new Writable<ReadonlySet<OperationName>>(new Set(), Object.is, src.onError);
    this.failureValue = new Writable<Failure | null>(null, Object.is, src.onError);
    this.startedRunIdValue = new Writable<StartedRun | null>(null, Object.is, src.onError);
    this.stopConfirmedForValue = new Writable<string | null>(null, Object.is, src.onError);
    this.busy = this.busyValue.readonly();
    this.failure = this.failureValue.readonly();
    this.startedRunId = this.startedRunIdValue.readonly();
    this.stopConfirmedFor = this.stopConfirmedForValue.readonly();
    this.stops.push(
      src.low.session.onMessages((batch) => this.onMessages(batch)),
      src.low.session.session.subscribe(() => {
        this.startedRunIdValue.set(null);
      }),
      src.low.run.starting.subscribe((starting) => {
        if (!starting || !this.pendingStartNotify) return;
        const notify = this.pendingStartNotify;
        this.pendingStartNotify = null;
        notify();
      }),
    );
  }

  private currentRunSwitchSeq(): number {
    return this.src.runSwitchSeq ? this.src.runSwitchSeq() : 0;
  }

  private currentLinkEpoch(): number {
    return this.src.connectionEpoch ? this.src.connectionEpoch.get() : 0;
  }

  private hasUnobservedStart(): boolean {
    if (this.src.hasUnobservedStart) return this.src.hasUnobservedStart();
    return this.src.low.run.starting.get();
  }

  // --- run ---------------------------------------------------------------------------------------

  start(
    intent: Intent = {},
    options: { file?: string; onStarted?: (started: RunAck) => void } = {},
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', 'the client was closed before start was sent', 'refused'),
      );
    }
    const request = this.requestOf(intent, options);
    if (request instanceof ActionError) return this.fail(request);
    const own = this.refusalOfStart();
    if (own) return this.fail(own);
    const startSwitchSeq = this.currentRunSwitchSeq();
    this.startEpoch += 1;
    let resolveStart!: () => void;
    let rejectStart!: (reason: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    let finished = false;
    let handedOff = false;
    const entry = {
      cancel: () => {
        if (finished) return;
        finished = true;
        if (this.activeStart === entry) {
          this.activeStart = null;
        }
        this.setBusy('start', false);
        if (handedOff) {
          rejectStart(
            this.record(
              new ActionError('closed', 'the client was closed before start was done', 'unknown'),
            ),
          );
        } else {
          rejectStart(
            new ActionError('closed', 'the client was closed before start was sent', 'refused'),
          );
        }
      },
    };
    this.activeStart = entry;
    const priorFailure = this.failureValue.get();
    const priorStopConfirmed = this.stopConfirmedForValue.get();
    // Notify Front busy/status/controls subscribers AFTER RunControl reserves startOperation,
    // startSwitchSeq, and startSending (hasUnobservedStart() === true) and BEFORE physical send:
    // sync stop()/forceStop() in subscribers bind to the new start while sync close() sends 0 HTTP.
    this.pendingStartNotify = () => {
      if (this.disposed || finished) return;
      this.setBusy('start', true);
      if (!this.disposed && !finished && this.failureValue.get() === priorFailure) {
        this.failureValue.set(null);
      }
      if (!this.disposed && !finished && this.stopConfirmedForValue.get() === priorStopConfirmed) {
        this.stopConfirmedForValue.set(null);
      }
    };
    const start = this.src.startRun
      ? this.src.startRun(
          request,
          () => !this.disposed && !finished,
          () => {
            handedOff = true;
          },
        )
      : this.src.low.run.start(request);
    this.pendingStartNotify = null;
    start.then(
      (started) => {
        if (finished) return;
        finished = true;
        if (this.activeStart === entry) {
          this.activeStart = null;
        }
        this.setBusy('start', false);
        if (!this.disposed && started) {
          const currentInstance = this.src.low.session.currentInstance();
          // Never overwrite current target from a late HTTP Ack after SessionFeed moved on.
          if (
            this.currentRunSwitchSeq() === startSwitchSeq &&
            (currentInstance === null || currentInstance === started.instance) &&
            this.src.low.session.session.get()?.id !== started.run_id
          ) {
            this.startedRunIdValue.set({ instance: started.instance, runId: started.run_id });
          }
          options.onStarted?.(started);
        }
        resolveStart();
      },
      (error: unknown) => {
        if (finished) return;
        finished = true;
        if (this.activeStart === entry) {
          this.activeStart = null;
        }
        this.setBusy('start', false);
        rejectStart(this.record(actionError(error)));
      },
    );
    return promise;
  }

  currentStartedRunId(): string | null {
    const started = this.startedRunIdValue.get();
    if (!started) return null;
    const currentInstance = this.src.low.session.currentInstance();
    if (currentInstance !== null && currentInstance !== started.instance) return null;
    return this.src.low.session.session.get()?.id === started.runId ? null : started.runId;
  }

  currentStartedTarget(): RunTarget | null {
    const started = this.startedRunIdValue.get();
    if (!started) return null;
    const currentInstance = this.src.low.session.currentInstance();
    if (currentInstance !== null && currentInstance !== started.instance) return null;
    if (this.src.low.session.session.get()?.id === started.runId) return null;
    return { instance: started.instance, run_id: started.runId };
  }

  isAwaitingRunSession(): boolean {
    return this.currentStartedRunId() !== null;
  }

  isStopConfirmed(): boolean {
    const id = this.stopConfirmedForValue.get();
    const session = this.src.low.session.session.get();
    return id !== null && session !== null && isRunActive(session) && session.id === id;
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
    options: { file?: string; text?: string; signal?: AbortSignal; fresh?: boolean } = {},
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
        : this.checks.find((c) => c.key === key && !(options.fresh && c === this.checks[0]));
    if (going) {
      return going.addCaller(signal);
    }
    return this.enqueue(key, signal, (httpSignal) =>
      this.src.low.check(request, { signal: httpSignal }).then((result) => {
        if (!this.disposed && options.text === undefined) {
          this.src.onCheck?.(result, options.file ?? this.src.initialFile());
        }
        return result;
      }),
    );
  }

  /** Reads a configuration file as it is saved. Its failure is the caller's: it is not kept for `status.problem`. */
  readConfig(options: { file?: string } = {}): Promise<ConfigText> {
    const named = options.file ?? this.src.initialFile();
    if (named === null) return Promise.reject(noFileError());
    return this.src.low.config(named).catch((error: unknown) => {
      throw actionError(error);
    });
  }

  /** Saves a text as a configuration file. Its failure is the caller's: it is not kept for `status.problem`. */
  saveConfig(options: { file?: string; text: string; stamp: string | null }): Promise<SavedConfig> {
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
    return this.enqueue(key, null, (httpSignal) =>
      this.src.low.describe(request, { signal: httpSignal }),
    );
  }

  /** The line of the checks: one is sent after the answer to the one before. `key` null: nothing is shared. */
  private enqueue(
    key: string | null,
    initialSignal: AbortSignal | null,
    run: (httpSignal: AbortSignal) => Promise<CheckResult>,
  ): Promise<CheckResult> {
    const callers: (AbortSignal | null)[] = [initialSignal];
    const httpAc = new AbortController();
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

    const checkAllAbortedWhileQueued = () => {
      if (settled || handedOff) return;
      if (callers.length > 0 && callers.every((s) => s?.aborted)) {
        const aborted = callers[0]!;
        finishErr(
          abortedActionError(aborted, 'the check was aborted before it was sent', 'refused'),
        );
      }
    };

    const watchCaller = (sig: AbortSignal | null) => {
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
      if (this.disposed) {
        finishErr(closedCheck());
        resolveDone();
        return;
      }
      const aborted = callers.every((s) => s?.aborted) ? callers[0] : null;
      if (aborted) {
        finishErr(
          abortedActionError(aborted, 'the check was aborted before it was sent', 'refused'),
        );
        resolveDone();
        return;
      }
      removeListeners();
      if (settled) {
        resolveDone();
        return;
      }
      if (this.disposed) {
        finishErr(closedCheck());
        resolveDone();
        return;
      }
      const abortedAfterCleanup = callers.every((s) => s?.aborted) ? callers[0] : null;
      if (abortedAfterCleanup) {
        finishErr(
          abortedActionError(
            abortedAfterCleanup,
            'the check was aborted before it was sent',
            'refused',
          ),
        );
        resolveDone();
        return;
      }
      handedOff = true;
      run(httpAc.signal).then(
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
    // A field the client does not know (a misspelt `scenaro` from plain JavaScript) would be dropped and the run
    // started without it: refuse it instead.
    const unknown = Object.keys(intent).filter((k) => !INTENT_FIELDS.has(k));
    if (unknown.length > 0) {
      return new ActionError(
        'unknown-field',
        `the intent has ${unknown.join(', ')}, which start and check do not know: the fields are ${[...INTENT_FIELDS].join(', ')}`,
        'refused',
      );
    }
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
        const pin = readSessionSyncedPin(this.src.low.session);
        const syncedTarget = pin.target
          ? { instance: pin.target.instance, run_id: pin.target.run_id }
          : null;
        const syncedNow = link === 'online' || pin.synced;
        if (
          link !== 'rejected' &&
          link !== 'incompatible' &&
          ((entryTarget !== null && !sameOptionalRunTarget(entryTarget, currentTarget)) ||
            (entryTarget === null &&
              syncedNow &&
              !sameOptionalRunTarget(syncedTarget, currentTarget)))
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
        this.startedRunId,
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

  private hasLocalStart(): boolean {
    if (this.hasUnobservedStart() || this.currentStartedRunId() !== null) return true;
    const active = this.src.activeTarget?.() ?? null;
    return active !== null && !sameRunTarget(active, this.src.low.session.currentTarget());
  }

  private needsSyncForStop(): boolean {
    return !this.hasLocalStart() && linkOf(this.src.snapshot()) === 'connecting';
  }

  private isObservedControllableTarget(target: RunTarget): boolean {
    const started = this.currentStartedTarget();
    if (started !== null && !sameRunTarget(target, started)) return false;
    const current = this.src.low.session.currentTarget();
    if (!sameRunTarget(target, current)) return false;
    const session = this.src.low.session.session.get();
    if (!session || session.id !== target.run_id) return false;
    // Active controllable states include starting, waiting, running, paused, AND stopping.
    return isRunActive(session) && session.result === null;
  }

  private isStoppable(s: Snapshot): boolean {
    const run = runOf(s);
    const live = isRunActive(s.session) && run !== 'ended' && run !== 'crashed';
    return (
      this.hasLocalStart() ||
      s.busy.has('start') ||
      s.awaitingRunSession === true ||
      live ||
      run === 'starting' ||
      run === 'stopping' ||
      s.allowed?.stop.ok === true ||
      s.allowed?.force.ok === true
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
    const hasLocalStart = this.hasLocalStart();
    if (!hasLocalStart && link === 'offline' && this.src.low.session.currentInstance() === null) {
      const why = linkProblem(s);
      return new ActionError('offline', why?.message ?? 'offline', 'refused');
    }
    if (!hasLocalStart && s.allowed?.start.reason === 'starting') {
      return new ActionError('starting', 'wait until the new run can be identified', 'refused');
    }
    if (!this.isStoppable(s)) {
      const message =
        s.allowed?.stop.reason === 'not-running' && s.allowed.stop.message
          ? s.allowed.stop.message
          : 'no run is going: there is nothing to stop';
      return new ActionError('not-running', message, 'refused');
    }
    if (!hasLocalStart && this.src.low.session.currentTarget() === null) {
      return new ActionError('not-running', 'no run is going: there is nothing to stop', 'refused');
    }
    return null;
  }

  stop(target?: RunTarget): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', 'the client was closed before stop was sent', 'refused'),
      );
    }
    const explicitTarget = target
      ? { instance: target.instance, run_id: target.run_id }
      : undefined;
    // Explicit stop on an already-observed controllable T works immediately, even while a start Ack is pending.
    if (
      explicitTarget &&
      !this.hasUnobservedStart() &&
      this.isObservedControllableTarget(explicitTarget)
    ) {
      return this.stopReady(explicitTarget);
    }
    if (this.needsSyncForStop()) {
      const callStartEpoch = this.startEpoch;
      const entryTarget = explicitTarget ?? this.snapshotTarget();
      const entryKey = entryTarget ? JSON.stringify(entryTarget) : null;
      if (
        !explicitTarget &&
        this.syncingStop &&
        this.syncingStop.startEpoch === callStartEpoch &&
        this.syncingStop.entryKey === entryKey
      ) {
        return this.syncingStop.promise;
      }
      // Untargeted stop before start must NOT wake up or future-reserve onto a subsequent start().
      const pending = this.waitForSync(
        'stop',
        true,
        undefined,
        undefined,
        undefined,
        entryTarget,
      ).then(
        (sync) => {
          if (this.syncingStop?.promise === pending) this.syncingStop = null;
          if (this.disposed) {
            return Promise.reject(
              new ActionError('closed', 'the client was closed before stop was sent', 'refused'),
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
                'no run was running when stop was requested (a later start is not stopped)',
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
          return this.stopReady(pinnedTarget ?? undefined);
        },
        (error: unknown) => {
          if (this.syncingStop?.promise === pending) this.syncingStop = null;
          throw error;
        },
      );
      if (!explicitTarget) {
        this.syncingStop = { promise: pending, startEpoch: callStartEpoch, entryKey };
      }
      return pending;
    }
    return this.stopReady(explicitTarget);
  }

  private stopReady(target?: RunTarget): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', 'the client was closed before stop was sent', 'refused'),
      );
    }
    if (target) {
      const observedControllable = this.isObservedControllableTarget(target);
      if (!observedControllable) {
        const current = this.src.low.session.currentTarget();
        const active = this.src.activeTarget?.() ?? current;
        const started = this.startedRunIdValue.get();
        const effectiveRunId = started?.runId ?? active?.run_id ?? null;
        const effectiveInstance = started?.instance ?? active?.instance ?? current?.instance;
        if (effectiveRunId !== target.run_id || effectiveInstance !== target.instance) {
          return this.fail(
            new ActionError('session-changed', 'the confirmed run has changed', 'refused'),
          );
        }
      }
    }
    const refusal = this.refusalBeforeStop(this.src.snapshot(), 'stop', target);
    if (refusal) return refusal.code === 'closed' ? Promise.reject(refusal) : this.fail(refusal);
    return this.once('stop', false, target);
  }

  forceStop(target?: RunTarget): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', 'the client was closed before force_stop was sent', 'refused'),
      );
    }
    // If the target is already an observed controllable T (including 'stopping'), allow forceStop even while Ack is pending
    // once SessionFeed has observed the run (hasUnobservedStart() is false).
    if (this.hasUnobservedStart()) {
      return this.fail(
        new ActionError('starting', 'wait until the new run can be identified', 'refused'),
      );
    }
    const explicitTarget = target
      ? { instance: target.instance, run_id: target.run_id }
      : undefined;
    const observedExplicit =
      explicitTarget !== undefined && this.isObservedControllableTarget(explicitTarget);
    if (!observedExplicit && this.needsSyncForStop()) {
      const callStartEpoch = this.startEpoch;
      const entryTarget = explicitTarget ?? this.snapshotTarget();
      const entryKey = entryTarget ? JSON.stringify(entryTarget) : null;
      if (
        !explicitTarget &&
        this.syncingForceStop &&
        this.syncingForceStop.startEpoch === callStartEpoch &&
        this.syncingForceStop.entryKey === entryKey
      ) {
        return this.syncingForceStop.promise;
      }
      const pending = this.waitForSync(
        'force_stop',
        true,
        undefined,
        undefined,
        undefined,
        entryTarget,
      ).then(
        (sync) => {
          if (this.syncingForceStop?.promise === pending) this.syncingForceStop = null;
          if (this.disposed) {
            return Promise.reject(
              new ActionError(
                'closed',
                'the client was closed before force_stop was sent',
                'refused',
              ),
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
                'no run was running when force_stop was requested (a later start is not stopped)',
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
          return this.forceStopReady(pinnedTarget ?? undefined);
        },
        (error: unknown) => {
          if (this.syncingForceStop?.promise === pending) this.syncingForceStop = null;
          throw error;
        },
      );
      if (!explicitTarget) {
        this.syncingForceStop = { promise: pending, startEpoch: callStartEpoch, entryKey };
      }
      return pending;
    }
    return this.forceStopReady(explicitTarget);
  }

  private forceStopReady(target?: RunTarget): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', 'the client was closed before force_stop was sent', 'refused'),
      );
    }
    if (this.hasUnobservedStart()) {
      return this.fail(
        new ActionError('starting', 'wait until the new run can be identified', 'refused'),
      );
    }
    const observedExplicit = target !== undefined && this.isObservedControllableTarget(target);
    if (target && !observedExplicit) {
      const current = this.src.low.session.currentTarget();
      const active = this.src.activeTarget?.() ?? current;
      const started = this.startedRunIdValue.get();
      const effectiveRunId = started?.runId ?? active?.run_id ?? null;
      const effectiveInstance = started?.instance ?? active?.instance ?? current?.instance;
      if (effectiveRunId !== target.run_id || effectiveInstance !== target.instance) {
        return this.fail(
          new ActionError('session-changed', 'the confirmed run has changed', 'refused'),
        );
      }
    }
    const refusal = this.refusalBeforeStop(this.src.snapshot(), 'force_stop', target);
    if (refusal) return refusal.code === 'closed' ? Promise.reject(refusal) : this.fail(refusal);
    return this.once('force_stop', true, target);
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

  /** Repeated requests for the same run share one operation. */
  private once(
    name: 'stop' | 'force_stop',
    force: boolean,
    explicitTarget?: RunTarget,
  ): Promise<void> {
    const capture = this.src.captureStop(explicitTarget);
    const key = capture.key;
    const running = this.inFlight.get(name);
    if (running?.key === key) return running.promise;
    this.failureValue.set(null);
    // Final synchronous pre-send re-check right after failureValue notification (before registering
    // inFlight) so synchronous front.close() inside a status/failure subscriber causes zero unhandled
    // rejections, zero physical sends, and outcome: 'refused'.
    if (this.disposed) {
      return Promise.reject(
        new ActionError('closed', `the client was closed before ${name} was sent`, 'refused'),
      );
    }
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<void>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    let finished = false;
    let handedOff = false;
    const entry = {
      key,
      promise,
      cancel: () => {
        if (finished) return;
        finished = true;
        if (this.inFlight.get(name) === entry) {
          this.inFlight.delete(name);
          this.setBusy(name, false);
        }
        if (handedOff) {
          reject(
            this.record(
              new ActionError('closed', `the client was closed before ${name} was done`, 'unknown'),
            ),
          );
        } else {
          reject(
            new ActionError('closed', `the client was closed before ${name} was sent`, 'refused'),
          );
        }
      },
    };
    this.inFlight.set(name, entry);
    // The low-level method snapshots the target before any Front busy notification.
    const operation = capture.send(
      force,
      () => !this.disposed && !finished,
      () => {
        handedOff = true;
      },
    );
    if (!finished) {
      if (this.busyValue.get().has(name)) this.busyValue.set(new Set(this.busyValue.get()));
      else this.setBusy(name, true);
    }
    operation.then(
      (ack) => {
        if (finished) return;
        finished = true;
        this.stopConfirmedForValue.set(ack.run_id);
        if (this.inFlight.get(name) === entry) {
          this.inFlight.delete(name);
          this.setBusy(name, false);
        }
        resolve();
      },
      (error: unknown) => {
        if (finished) return;
        finished = true;
        if (this.inFlight.get(name) === entry) {
          this.inFlight.delete(name);
          this.setBusy(name, false);
        }
        reject(this.record(actionError(error)));
      },
    );
    return promise;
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
    if (!Number.isFinite(atMs) || atMs < 0) {
      return this.fail(
        new ActionError(
          'invalid-argument',
          'run_until needs a time in milliseconds, 0 or more',
          'refused',
        ),
      );
    }
    const validated = validateTimeActionOptions(options);
    if (validated instanceof ActionError) return this.fail(validated);
    return this.executeTime<StepWindow>(
      'run_until',
      { command: 'run_until', at_ms: atMs },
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

    if (currentLink === 'connecting') {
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

    // resume(): no-op if already paused === false and running (not stopping, not pre-run).
    // pause(): NEVER elided even when paused === true (§4.1).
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
      const finalPreSendFailure = this.preSendTimeCheck(
        op,
        T,
        L,
        signal,
        deadline,
        fromNs,
        startEpoch,
      );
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

      // Physical HTTP send — zero re-entrancy points between finalPreSendFailure check above and here.
      handedOff = true;
      this.src.http(
        {
          method: 'POST',
          path: 'api/time',
          body,
          signal: reqAc.signal,
          timeoutMs: httpTimeoutMs,
        },
        (outcome) => {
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
        },
      );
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

  private onMessages(batch: readonly ServerMessage[]): void {
    for (const message of batch) {
      const started = this.startedRunIdValue.get();
      if (started !== null) {
        if (message.type === 'hello') {
          if (message.instance !== started.instance || message.session?.id !== started.runId) {
            this.startedRunIdValue.set(null);
          }
        } else if (message.type === 'session') {
          this.startedRunIdValue.set(null);
        } else if (message.type === 'allowed' && message.allowed.start.ok) {
          this.startedRunIdValue.set(null);
        }
      }
    }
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
      entry.cancel(
        new ActionError('closed', `the client was closed before ${entry.op} was done`, 'unknown'),
      );
    }
    this.activeTimeOps.clear();
  }
}
