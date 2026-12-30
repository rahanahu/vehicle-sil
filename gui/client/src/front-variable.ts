// One variable as the front door shows it: `client.variable('Engine.engine.throttle')`. The value state, whether it can
// be written, write serialization, compound exclusion, and write status come from the single GuiClient-owned
// `VariableBinder` (zero shadow write state, single upstream VariableWatch, zero-allocation unsubscribed get()).
import {
  type GuiClient,
  clientBatchCoordinator,
  clientErrorSink,
  clientVariableBinder,
} from './client';
import {
  ActionError,
  type BindRangeOptions,
  type Control,
  type FlatVariableWrites,
  type FrontQueuedOperation,
  type FrontVariable,
  type FrontWriteAppliedOptions,
  type FrontWriteOptions,
  type QueuedWrite,
  type RangeInputLike,
  type Reason,
  type RunState,
  type VariableSubscribeOptions,
  type VariableView,
  type VariableWriteLatestOptions,
  type WriteResult,
} from './front-types';
import { actionError } from './front-actions';
import { onItsWay, sameData } from './front-compose';
import { bindRangeControl } from './front-range';
import type { RunTarget } from './session';
import { isHolding, isRunActive, type SessionView } from './session-state';
import type { BoundVariable } from './variable-binding';
import {
  QUEUED_ON_SETTLED_SYMBOL,
  attachVariableViewMeta,
  extractWriteInitiator,
  readVariableViewMeta,
} from './variable-binding-types';
import type {
  ValueCondition,
  WriteBlock,
  WriteOutcomePhase,
  WriteStatus,
  WriteValue,
} from './variable-state';
import { Readable, Writable, rethrowLater } from './values';
import {
  DEFAULT_TIMEOUT_MS,
  ENQUEUE_CLOCK,
  EnqueueClock,
  GET_LAST_OPERATION,
  GET_SETTLED,
  InternalClientVariables,
  InternalQueuedOperation,
  ON_SETTLED,
  OperationView,
  REQUESTED_AT_MS,
  RUN_EPOCH,
  VariablePeer,
  VariableRef,
  VariableValue,
  VariableWatch,
  WATCH_PERIOD_MS,
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  WRITE_TIMEOUT_MS,
  WriteAppliedWaitOptions,
  WriteError,
  WriteOptions,
  copyWriteTargets,
  isAbortSignalLike,
  validateWriteOptions,
  validateWriteTargetsMap,
  validateWriteWaitOptions,
} from './variables';
import {
  REQUIRE_ALL_QUEUED,
  TIMER_MAX_MS,
  guardedWriteOptions,
  withWriteDispatchHook,
} from './variables-types';
import { failedWriteError } from './variables-wire';
import { failedOutcome } from './write-outcome';

export { capturePeerTarget, copyWriteTargetRef } from './variables';

const FRONT_WRITE_OPTION_FIELDS = new Set([
  'target',
  'targets',
  'atMs',
  'late',
  'timeoutMs',
  'allowPausedWait',
  'keepalive',
  'signal',
]);
const FRONT_WRITE_LATEST_OPTION_FIELDS = new Set(['target', 'atMs', 'late', 'signal']);
const FRONT_SUBSCRIBE_OPTION_FIELDS = new Set(['periodMs', 'signal', 'immediate']);

// `launcher` is not here: its sentence is the launcher's own (BoundVariable.launcherReason)
const WHY_BLOCKED: Record<Exclude<WriteBlock, 'launcher'>, string> = {
  'read-only': 'this variable is an output of the ECU: it cannot be written',
  disconnected: 'the connection to the GUI server is down: wait until it is back',
  'not-ready':
    'the variables are not available now (no run, or the variables of the run are not ready)',
  ended: 'the run has ended: start a new one to write again',
  missing: 'this variable is not in the current run: check the names (ECU and variable)',
  'peer-disconnected': 'the ECU is not connected to the Control Server now',
  'step-in-progress':
    'a step-and-read operation is in progress: wait until it finishes before writing',
  parameter: 'a parameter can be written only before the first step: start the run paused',
  'no-range': 'the variable has no range (min and max)',
  'no-value': 'there is no value yet',
};

/** The reason (stable code and English sentence) for a value that is not a live one (null while it is live). */
export function noteReasonOf(condition: ValueCondition): Reason | null {
  switch (condition.kind) {
    case 'live':
      return null;
    case 'paused':
      return { code: 'paused', message: 'the value at the paused time' };
    case 'waiting':
      return { code: 'waiting', message: 'no value has arrived yet' };
    case 'missing':
      return {
        code: 'missing',
        message: 'this variable is not in the current run: check the names (ECU and variable)',
      };
    case 'ended':
      return { code: 'ended', message: 'the last value of the run that has ended' };
    case 'unavailable':
      return {
        code: 'unavailable',
        message:
          'the variables are not available now (no run, or the variables of the run are not ready)',
      };
    case 'stale':
      return {
        connection: {
          code: 'stale-connection',
          message: 'the connection to the GUI server is down: the value may be out of date',
        },
        reconnecting: {
          code: 'stale-reconnecting',
          message: 'the server is connecting to the launcher again: the value may be out of date',
        },
        peer: {
          code: 'stale-peer',
          message: 'the ECU is not connected to the Control Server: the value may be out of date',
        },
        reading: {
          code: 'stale-reading',
          message: condition.awaitingStopPoint
            ? 'waiting for a value confirmed at the current simulation time'
            : 'reading the values keeps failing: the value may be out of date',
        },
      }[condition.why];
  }
}

/** The sentence for a value that is not a live one (null while it is live). */
export function noteOf(condition: ValueCondition): string | null {
  return noteReasonOf(condition)?.message ?? null;
}

function textOf(bound: BoundVariable): string {
  const value = bound.reading?.value;
  if (value === undefined || value === null) return '';
  const item = bound.info?.enum?.find((e) => e.value === value);
  return item ? item.name : String(value);
}

/** Split `"Peer.variable"` at the first dot (as the scenario files do); an object is taken as it is. */
export function refOf(ref: string | VariableRef): VariableRef {
  if (typeof ref !== 'string') return { peer: ref.peer, name: ref.name };
  const dot = ref.indexOf('.');
  if (dot <= 0 || dot === ref.length - 1) {
    throw new ActionError(
      'invalid-argument',
      `'${ref}' is not "ECU.variable": write the ECU's name, a dot, then the variable (or pass {peer, name} for an ECU whose name has a dot)`,
      'refused',
    );
  }
  return { peer: ref.slice(0, dot), name: ref.slice(dot + 1) };
}

/** Value-copies `options.target` if provided, returning `null` otherwise. */
export function copyWriteTarget(options?: {
  readonly target?: RunTarget | undefined;
}): RunTarget | null {
  const target = options?.target;
  if (!target) return null;
  return { instance: target.instance, run_id: target.run_id };
}

function validateTargetField(target: unknown): ActionError | null {
  if (target === undefined) return null;
  if (typeof target !== 'object' || target === null || Array.isArray(target)) {
    return new ActionError(
      'invalid-argument',
      'options.target must be a { instance, run_id } object',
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
  return null;
}

export function validateFrontWriteOptions(options: unknown): ActionError | null {
  if (options === undefined) return null;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    return new ActionError('invalid-argument', 'the options of write must be an object', 'refused');
  }
  const candidate = options as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !FRONT_WRITE_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    return new ActionError(
      'unknown-field',
      `the options of write have ${unknown.join(', ')}, which write does not know: the fields are ${[...FRONT_WRITE_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const targetErr = validateTargetField(candidate['target']);
  if (targetErr) return targetErr;
  const allowPausedWait = candidate['allowPausedWait'];
  if (allowPausedWait !== undefined && typeof allowPausedWait !== 'boolean') {
    return new ActionError(
      'invalid-argument',
      'options.allowPausedWait must be true or false',
      'refused',
    );
  }
  const rest: Record<string, unknown> = {};
  for (const key of Object.keys(candidate)) {
    if (key !== 'target' && key !== 'allowPausedWait') rest[key] = candidate[key];
  }
  const err = validateWriteOptions(rest);
  return err ? new ActionError(err.code ?? 'invalid-argument', err.message, 'refused') : null;
}

export function validateWriteLatestOptions(options: unknown): VariableWriteLatestOptions {
  if (options === undefined) return {};
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError(
      'invalid-argument',
      'the options of writeLatest must be an object',
      'refused',
    );
  }
  const candidate = options as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !FRONT_WRITE_LATEST_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of writeLatest have ${unknown.join(', ')}, which writeLatest does not know: the fields are ${[...FRONT_WRITE_LATEST_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const targetErr = validateTargetField(candidate['target']);
  if (targetErr) throw targetErr;
  const rest: Record<string, unknown> = {};
  for (const key of Object.keys(candidate)) {
    if (key !== 'target') rest[key] = candidate[key];
  }
  const err = validateWriteOptions(rest);
  if (err) {
    throw new ActionError(err.code ?? 'invalid-argument', err.message, 'refused');
  }
  return candidate as VariableWriteLatestOptions;
}

export function validateFrontWaitOptions(options: unknown): ActionError | null {
  const err = validateWriteWaitOptions(options);
  return err ? new ActionError(err.code ?? 'invalid-argument', err.message, 'refused') : null;
}

export function validateFrontSubscribeOptions(options: unknown): VariableSubscribeOptions {
  if (options === undefined) return {};
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ActionError(
      'invalid-argument',
      'the options of subscribe must be an object',
      'refused',
    );
  }
  const candidate = options as Record<string, unknown>;
  const unknown = Object.keys(candidate).filter((k) => !FRONT_SUBSCRIBE_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of subscribe have ${unknown.join(', ')}, which subscribe does not know: the fields are ${[...FRONT_SUBSCRIBE_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const periodMs = candidate['periodMs'];
  if (
    periodMs !== undefined &&
    (typeof periodMs !== 'number' ||
      !Number.isFinite(periodMs) ||
      periodMs < WATCH_PERIOD_MS_MIN ||
      periodMs > WATCH_PERIOD_MS_MAX)
  ) {
    throw new ActionError(
      'invalid-argument',
      `options.periodMs must be a finite number of milliseconds between ${WATCH_PERIOD_MS_MIN} and ${WATCH_PERIOD_MS_MAX}`,
      'refused',
    );
  }
  const signal = candidate['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const immediate = candidate['immediate'];
  if (immediate !== undefined && typeof immediate !== 'boolean') {
    throw new ActionError('invalid-argument', 'options.immediate must be a boolean', 'refused');
  }
  return {
    ...(periodMs !== undefined ? { periodMs } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(immediate !== undefined ? { immediate } : {}),
  };
}

/** Standalone English note shown for non-live variable values when the connection was rejected. */
export const REJECTED_VARIABLE_NOTE =
  'Connection rejected. Values are from the previous session. Open the new server URL in a new tab.';

const REJECTED_VARIABLE_REASON: Reason = {
  code: 'rejected',
  message: REJECTED_VARIABLE_NOTE,
};

function connectionRejectedReason(launcher: Control): Reason | null {
  return !launcher.ok && launcher.reason?.code === 'rejected' ? REJECTED_VARIABLE_REASON : null;
}

function whyOf(bound: BoundVariable, launcher: Control): Reason | null {
  const rejected = connectionRejectedReason(launcher);
  if (bound.block === null) return rejected ?? launcher.reason;
  // bind sets launcherReason whenever block is `launcher`
  if (bound.block === 'launcher') return rejected ?? bound.launcherReason ?? launcher.reason;
  if (bound.block === 'disconnected' && rejected !== null) return rejected;
  return { code: bound.block, message: WHY_BLOCKED[bound.block] };
}

function phaseFromStatus(status: WriteStatus): WriteOutcomePhase {
  switch (status.kind) {
    case 'idle':
      return 'idle';
    case 'sending':
      return 'sending';
    case 'queued':
      return 'queued';
    case 'applied':
      return 'applied';
    case 'invalid':
    case 'dropped':
    case 'refused':
      return 'not-applied';
    case 'failed':
      return status.phase ?? 'unknown';
    case 'no-answer':
    case 'closed':
      return 'unknown';
  }
}

/**
 * Resolves coalesced `display_value` (`pending_value -> sending -> queued -> confirmed value`).
 * Resolves known enum name strings via `info.enum`; if schema is absent or enum string is unknown,
 * falls back to confirmed `reading.value ?? null` so `string` never leaks into `VariableValue`.
 */
export function resolveDisplayValue(
  bound: BoundVariable,
  pendingValue: WriteValue | null,
): VariableValue {
  const confirmed: VariableValue = bound.reading?.value ?? null;
  const status = bound.writeStatus;
  let candidate: WriteValue | null = pendingValue;
  if (candidate === null) {
    if (status.kind === 'sending') {
      candidate = status.value;
    } else if (status.kind === 'queued' && status.value !== null) {
      candidate = status.value;
    } else {
      return confirmed;
    }
  }
  if (typeof candidate === 'string') {
    const matched = bound.info?.enum?.find((item) => item.name === candidate);
    return matched !== undefined ? matched.value : confirmed;
  }
  return candidate;
}

export interface ViewOfOptions {
  readonly run?: RunState;
  readonly peers?: readonly VariablePeer[];
  readonly writePhase?: WriteOutcomePhase;
  readonly pendingValue?: WriteValue | null;
  readonly peerConnected?: boolean | null;
}

/**
 * `launcher` is what the launcher accepts for a write now (`state.allowed.write`, with the connection and the run). The
 * variable's own reason (it is an output, the ECU is not connected, ...) comes first; otherwise the launcher's, as
 * `bind` reports it (`block` `launcher`) or as `launcher` has it.
 */
export function viewOf(
  bound: BoundVariable,
  activeWriting: boolean,
  problem: Reason | null,
  launcher: Control,
  extras?: ViewOfOptions,
): VariableView {
  const status = bound.writeStatus;
  const cond = bound.condition;
  const origin = bound.reading?.sampleConnection;
  const hasLiveOrigin = typeof origin === 'number' && Number.isSafeInteger(origin) && origin > 0;
  const measured =
    bound.availability !== 'inactive' &&
    hasLiveOrigin &&
    ((extras?.run === 'paused' &&
      cond.kind === 'paused' &&
      cond.reading.paused &&
      cond.reading.holding !== true &&
      cond.reading.simNs != null &&
      cond.reading.timeEpoch != null) ||
      (extras?.run === 'running' && cond.kind === 'live' && !cond.reading.paused)) &&
    (extras?.peers?.some(
      (p) => p.name === bound.ref.peer && p.connected && p.connection_id === origin,
    ) ??
      false);
  const failed =
    status.kind === 'invalid' || status.kind === 'dropped' || 'code' in status
      ? ({
          code: 'code' in status && status.code ? status.code : status.kind,
          message: status.message,
        } as Reason)
      : null;
  const pendingValue = extras?.pendingValue ?? null;
  const writePhase = extras?.writePhase ?? phaseFromStatus(status);
  const peerConnected =
    extras?.peerConnected !== undefined
      ? extras.peerConnected
      : bound.info !== undefined
        ? bound.block !== 'peer-disconnected'
        : null;
  const rejected = connectionRejectedReason(launcher);
  return {
    info: bound.info ?? null,
    value: bound.reading?.value ?? null,
    current_value: measured ? (bound.reading?.value ?? null) : null,
    display_value: resolveDisplayValue(bound, pendingValue),
    pending_value: pendingValue,
    text: textOf(bound),
    unit: bound.info?.unit ?? '',
    min: bound.info?.min ?? null,
    max: bound.info?.max ?? null,
    step: bound.info?.step ?? null,
    sample_ms: bound.reading?.sampleMs ?? null,
    sample_ns: bound.reading?.sampleNs ?? null,
    sample_seq: bound.reading?.sampleSeq ?? null,
    peer_connected: peerConnected,
    stale: bound.condition.kind === 'stale',
    note:
      rejected !== null && bound.condition.kind !== 'live'
        ? rejected.message
        : noteOf(bound.condition),
    availability: bound.availability,
    can_write: bound.block === null && launcher.ok,
    why: whyOf(bound, launcher),
    writing:
      activeWriting ||
      status.kind === 'sending' ||
      status.kind === 'queued' ||
      pendingValue !== null ||
      bound.pending !== null,
    problem: problem ?? failed,
    condition: bound.condition,
    block: bound.block,
    write_phase: writePhase,
    write_status: status,
  };
}

/**
 * 2-channel-safe stationary-pause predicate (`04-unified-design.md` §1.3C):
 * returns `true` only when the active run is stationary paused (`!onItsWay`) AND has not already
 * advanced past the write's enqueue clock (or scheduled `atMs`) on the Runner stdout channel while
 * the WS `operation` result is still in flight on the gRPC channel.
 */
export function isStationaryPausedBeforeApply(
  session: SessionView | null,
  enqueueClock: EnqueueClock | null,
  requestedAtMs: number | null,
): boolean {
  if (!session || !isRunActive(session)) return false;
  if (onItsWay(session)) return false;
  const ls = session.launcherState;
  const pausedNow = isHolding(session) || ls?.paused === true;
  if (!pausedNow) return false;
  if (enqueueClock !== null) {
    const advancedPastEnqueue =
      (ls?.time_epoch !== undefined &&
        enqueueClock.timeEpoch !== null &&
        ls.time_epoch > enqueueClock.timeEpoch) ||
      (enqueueClock.holding && ls?.holding === false) ||
      (ls?.paused_at_ns != null &&
        enqueueClock.pausedAtNs != null &&
        ls.paused_at_ns > enqueueClock.pausedAtNs);
    if (requestedAtMs === null) {
      if (enqueueClock.paused && advancedPastEnqueue) {
        return false;
      }
    } else if (!enqueueClock.paused || advancedPastEnqueue) {
      if (ls?.holding === false) {
        if (ls.paused_at_ns != null) {
          const scaled = Math.round(requestedAtMs * 1_000_000);
          if (!Number.isFinite(scaled)) {
            if (scaled < 0) return false;
          } else if (ls.paused_at_ns >= BigInt(scaled)) {
            return false;
          }
        } else if (ls.paused_at_ms != null && ls.paused_at_ms >= requestedAtMs) {
          return false;
        }
      }
    }
  }
  return true;
}

export function runPausedError(
  operation: OperationView | null = null,
  outcome: 'refused' | 'unknown' = 'refused',
): ActionError {
  return new ActionError(
    'run-paused',
    'the run is paused: resume or step the run (or pass allowPausedWait: true) to wait for the write to apply',
    outcome,
    [],
    undefined,
    operation,
  );
}

/** Computes a single monotonic real-time deadline (`Date.now()` ms) for a high-level write. */
export function computeWriteDeadline(options?: FrontWriteAppliedOptions): number {
  const budgetMs = Math.min(options?.timeoutMs ?? WRITE_TIMEOUT_MS, TIMER_MAX_MS);
  return Date.now() + budgetMs;
}

/**
 * Escalates uncertain post-POST `queued.applied()` failures (`run-paused`, `aborted`, `timeout`,
 * `disconnected`, `closed`, `no-answer`) to `outcome: 'unknown'` while always preserving `err.operation`.
 * Confirmed zero-applied ECU settlements (e.g. `late`, `rejected` with `applied_writes === 0`) keep `'refused'`.
 */
export function escalatePostPostWriteError(
  error: unknown,
  queued: { readonly run_id: string; readonly seq: number },
): ActionError {
  const err = writeFailure(error);
  const op: OperationView = err.operation ?? {
    run_id: queued.run_id,
    seq: queued.seq,
    state: 'unknown',
    done: false,
    peers: {},
  };
  const uncertainCode =
    err.code === 'run-paused' ||
    err.code === 'aborted' ||
    err.code === 'timeout' ||
    err.code === 'disconnected' ||
    err.code === 'closed' ||
    err.code === 'no-answer';
  if ((uncertainCode && err.outcome !== 'unknown') || err.operation === null) {
    return new ActionError(
      err.code,
      err.message,
      uncertainCode ? 'unknown' : err.outcome,
      err.findings,
      err.detail,
      op,
    );
  }
  return err;
}

/** A write that failed, as an ActionError (`no-answer` and `closed` may have been applied: `unknown`). */
export function writeFailure(error: unknown): ActionError {
  if (error instanceof ActionError) return error;
  if (error instanceof WriteError) {
    const outcome =
      error.kind === 'no-answer' || error.kind === 'closed'
        ? 'unknown'
        : error.kind === 'failed'
          ? failedOutcome(error.operation)
          : 'refused';
    return new ActionError(
      error.code ?? error.kind,
      error.message,
      outcome,
      [],
      undefined,
      error.operation,
    );
  }
  return actionError(error);
}

function waitFrontApplied(
  low: GuiClient,
  queuedOp: InternalQueuedOperation,
  waitOptions?: WriteAppliedWaitOptions,
  deadline?: number,
): Promise<OperationView> {
  const badWait = validateFrontWaitOptions(waitOptions);
  if (badWait) return Promise.reject(badWait);
  if (typeof queuedOp[ON_SETTLED] !== 'function') {
    return queuedOp.applied(waitOptions).catch((error: unknown) => {
      throw writeFailure(error);
    });
  }
  const knownOp = (): OperationView =>
    queuedOp[GET_LAST_OPERATION]?.() ?? {
      run_id: queuedOp.run_id,
      seq: queuedOp.seq,
      state: 'unknown',
      done: false,
      peers: {},
    };
  const signal = waitOptions?.signal;
  if (signal?.aborted) {
    return Promise.reject(
      new ActionError(
        'aborted',
        `the wait for the write (operation ${queuedOp.seq}) was aborted: it may still take effect`,
        'unknown',
        [],
        undefined,
        knownOp(),
      ),
    );
  }
  const alreadySettled = queuedOp[GET_SETTLED]?.() ?? null;
  if (alreadySettled !== null) {
    if (alreadySettled instanceof WriteError) {
      return Promise.reject(writeFailure(alreadySettled));
    }
    if (alreadySettled.state === 'applied') {
      return Promise.resolve(alreadySettled);
    }
    return Promise.reject(writeFailure(failedWriteError(alreadySettled)));
  }

  const allowPausedWait = waitOptions?.allowPausedWait === true;
  const enqueueClock = queuedOp[ENQUEUE_CLOCK] ?? null;
  const requestedAtMs = queuedOp[REQUESTED_AT_MS] ?? null;
  if (
    !allowPausedWait &&
    isStationaryPausedBeforeApply(low.session.session.get(), enqueueClock, requestedAtMs)
  ) {
    return Promise.reject(runPausedError(knownOp(), 'refused'));
  }

  const defaultMs = queuedOp[DEFAULT_TIMEOUT_MS] ?? WRITE_TIMEOUT_MS;
  const rawTimeoutMs =
    deadline !== undefined
      ? deadline - Date.now()
      : waitOptions?.timeoutMs !== undefined
        ? waitOptions.timeoutMs
        : defaultMs;
  if (rawTimeoutMs <= 0) {
    return Promise.reject(
      new ActionError(
        'timeout',
        `no result of the write (operation ${queuedOp.seq}) came in time`,
        'unknown',
        [],
        undefined,
        knownOp(),
      ),
    );
  }
  const timeoutMs = Math.min(rawTimeoutMs, TIMER_MAX_MS);

  return new Promise<OperationView>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    let unsubSettled: (() => void) | null = null;
    let unsubSession: (() => void) | null = null;
    let onAbort: (() => void) | null = null;

    const cleanup = () => {
      if (done) return false;
      done = true;
      clearTimeout(timer);
      timer = undefined;
      unsubSettled?.();
      unsubSettled = null;
      unsubSession?.();
      unsubSession = null;
      if (onAbort && signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
        onAbort = null;
      }
      return true;
    };

    const finishSettled = (outcome: OperationView | WriteError) => {
      if (!cleanup()) return;
      if (outcome instanceof WriteError) {
        reject(writeFailure(outcome));
      } else if (outcome.state === 'applied') {
        resolve(outcome);
      } else {
        reject(writeFailure(failedWriteError(outcome)));
      }
    };

    if (signal) {
      onAbort = () => {
        if (!cleanup()) return;
        reject(
          new ActionError(
            'aborted',
            `the wait for the write (operation ${queuedOp.seq}) was aborted: it may still take effect`,
            'unknown',
            [],
            undefined,
            knownOp(),
          ),
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    unsubSettled = queuedOp[ON_SETTLED]!(finishSettled);
    if (done) return;

    if (!allowPausedWait) {
      let pauseCheckQueued = false;
      unsubSession = low.session.session.subscribe(() => {
        if (done || pauseCheckQueued) return;
        pauseCheckQueued = true;
        queueMicrotask(() => {
          pauseCheckQueued = false;
          if (done) return;
          if (
            isStationaryPausedBeforeApply(low.session.session.get(), enqueueClock, requestedAtMs)
          ) {
            if (cleanup()) {
              reject(runPausedError(knownOp(), 'refused'));
            }
          }
        });
      });
      if (done) return;
    }

    const delayMs = Math.min(TIMER_MAX_MS, Math.max(1, Math.ceil(timeoutMs)));
    timer = setTimeout(() => {
      if (!cleanup()) return;
      reject(
        new ActionError(
          'timeout',
          `no result of the write (operation ${queuedOp.seq}) came in ${timeoutMs / 1000} s`,
          'unknown',
          [],
          undefined,
          knownOp(),
        ),
      );
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
  });
}

export function toLowWriteOptions(options?: FrontWriteAppliedOptions): WriteOptions | undefined {
  if (!options) return undefined;
  const out: WriteOptions = {};
  if (options.targets !== undefined) out.targets = copyWriteTargets(options.targets);
  if (options.atMs !== undefined) out.atMs = options.atMs;
  if (options.late !== undefined) out.late = options.late;
  if (options.timeoutMs !== undefined) out.timeoutMs = options.timeoutMs;
  if (options.keepalive !== undefined) out.keepalive = options.keepalive;
  if (options.signal !== undefined) out.signal = options.signal;
  return out;
}

export interface MakeVariableOptions {
  readonly run?: () => RunState;
  /** Called synchronously whenever the variable drops to 0 active subscribers. */
  readonly onIdle?: () => void;
}

function setOwnField<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

const FORBIDDEN_WRITE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * Validates and groups public `FlatVariableWrites` (`{ 'Peer.var': value }`) into peer-nested
 * wire batches. Rejects nested `{ [peer]: { [var]: value } }` objects and prototype-pollution
 * property segments (`__proto__`, `constructor`, `prototype`) at the public boundary.
 */
export function normalizeFrontVariableWrites(
  writes: FlatVariableWrites,
): Record<string, Record<string, WriteValue>> {
  if (typeof writes !== 'object' || writes === null || Array.isArray(writes)) {
    throw new ActionError(
      'invalid-argument',
      'writes must be a flat object mapping "Peer.variable" to a finite number, boolean, or string',
      'refused',
    );
  }
  const grouped: Record<string, Record<string, WriteValue>> = Object.create(null) as Record<
    string,
    Record<string, WriteValue>
  >;
  let count = 0;

  for (const [key, val] of Object.entries(writes as Record<string, unknown>)) {
    if (typeof val === 'object' && val !== null) {
      throw new ActionError(
        'invalid-argument',
        `nested write object for '${key}' is not supported: pass flat "Peer.variable" keys instead`,
        'refused',
      );
    }
    const ref = refOf(key);
    if (ref.peer.length === 0 || ref.name.length === 0) {
      throw new ActionError(
        'invalid-argument',
        'variable write requires non-empty peer and variable names',
        'refused',
      );
    }
    if (FORBIDDEN_WRITE_KEYS.has(ref.peer) || FORBIDDEN_WRITE_KEYS.has(ref.name)) {
      throw new ActionError(
        'invalid-argument',
        `variable write key '${key}' uses a forbidden property name`,
        'refused',
      );
    }
    if (
      (typeof val !== 'number' && typeof val !== 'boolean' && typeof val !== 'string') ||
      (typeof val === 'number' && !Number.isFinite(val))
    ) {
      throw new ActionError(
        'invalid-argument',
        `value for '${ref.peer}.${ref.name}' must be a finite number, boolean, or string`,
        'refused',
      );
    }
    let peerMap = Object.hasOwn(grouped, ref.peer) ? grouped[ref.peer] : undefined;
    if (!peerMap) {
      peerMap = Object.create(null) as Record<string, WriteValue>;
      grouped[ref.peer] = peerMap;
    }
    if (Object.hasOwn(peerMap, ref.name)) {
      throw new ActionError(
        'invalid-argument',
        `duplicate write for '${ref.peer}.${ref.name}' in the same batch`,
        'refused',
      );
    }
    peerMap[ref.name] = val;
    count += 1;
  }
  if (count === 0) {
    throw new ActionError(
      'invalid-argument',
      'writes must specify at least one variable',
      'refused',
    );
  }
  const out: Record<string, Record<string, WriteValue>> = {};
  for (const peer of Object.keys(grouped)) {
    const inner: Record<string, WriteValue> = {};
    for (const [name, val] of Object.entries(grouped[peer]!)) {
      setOwnField(inner, name, val);
    }
    setOwnField(out, peer, inner);
  }
  return out;
}

function currentRunEpoch(low: GuiClient): number {
  const vars = low.variables as InternalClientVariables & { runEpoch?(): number };
  return vars[RUN_EPOCH]?.() ?? vars.runEpoch?.() ?? 0;
}

function failAppliedWait(
  binder: ReturnType<typeof clientVariableBinder>,
  refs: readonly VariableRef[],
  runId: string,
  writeRunEpoch: number,
  ownerId: number | null,
  error: unknown,
): ActionError {
  const failure = writeFailure(error);
  if (binder) {
    const reason = { code: failure.code, message: failure.message };
    for (const ref of refs) {
      binder.recordWaitProblem(ref, runId, writeRunEpoch, reason, ownerId);
    }
  }
  return failure;
}

export interface InternalFrontQueuedOperation extends FrontQueuedOperation {
  /** Internal deadline-aware apply wait used by `front.writeVariables()` to share a single monotonic budget. */
  appliedWithDeadline?(deadline: number, options?: WriteAppliedWaitOptions): Promise<OperationView>;
}

export interface InternalQueuedWrite extends QueuedWrite {
  /** Internal deadline-aware apply wait used by `variable.write()` to share a single monotonic budget. */
  appliedWithDeadline?(deadline: number, options?: WriteAppliedWaitOptions): Promise<WriteResult>;
}

export function enqueueFrontVariables(
  low: GuiClient,
  grouped: Record<string, Record<string, WriteValue>>,
  refuse: () => ActionError | null,
  options?: FrontWriteAppliedOptions,
  pinnedTarget: RunTarget | null = copyWriteTarget(options),
  deadline?: number,
  requireAllQueued = false,
  onDispatch?: () => void,
): Promise<InternalFrontQueuedOperation> {
  if (options?.signal?.aborted) {
    return Promise.reject(
      new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
    );
  }
  if (deadline !== undefined && Date.now() >= deadline) {
    return Promise.reject(
      new ActionError('timeout', 'the write timed out before it was sent', 'refused'),
    );
  }
  const own = refuse();
  if (own) return Promise.reject(own);
  if (options?.targets !== undefined) {
    const validatedTargets = validateWriteTargetsMap(options.targets, Object.keys(grouped));
    if ('error' in validatedTargets) {
      return Promise.reject(
        new ActionError(
          validatedTargets.error.code ?? 'invalid-argument',
          validatedTargets.error.message,
          'refused',
        ),
      );
    }
  }

  const binder = clientVariableBinder(low);
  const writeRunEpoch = currentRunEpoch(low);
  let writeOwnerId: number | null = null;
  const refs = Object.entries(grouped).flatMap(([peer, peerWrites]) =>
    Object.keys(peerWrites).map((name) => ({ peer, name })),
  );
  const lowBaseOptions = requireAllQueued
    ? { ...toLowWriteOptions(options), [REQUIRE_ALL_QUEUED]: true as const }
    : toLowWriteOptions(options);
  const lowOptions =
    onDispatch !== undefined
      ? withWriteDispatchHook({ ...(lowBaseOptions ?? {}) }, onDispatch)
      : lowBaseOptions;
  const enqueuePromise = binder
    ? binder.enqueueExplicit(grouped, {
        pinnedTarget,
        writeOptions: lowOptions,
        deadline,
        signal: options?.signal,
        checkGate: refuse,
        toActionError: writeFailure,
        onOwnerAssigned: (ownerId) => {
          writeOwnerId = ownerId;
        },
      })
    : (low.variables.enqueue(
        grouped,
        guardedWriteOptions(
          {
            ...lowOptions,
            ...(pinnedTarget ? { instance: pinnedTarget.instance } : {}),
          },
          refuse,
          onDispatch,
        ),
      ) as Promise<InternalQueuedOperation>);

  return enqueuePromise.then(
    (queuedOp): InternalFrontQueuedOperation => {
      const runApplied = (waitOptions?: WriteAppliedWaitOptions, waitDeadline?: number) =>
        waitFrontApplied(low, queuedOp, waitOptions, waitDeadline).catch((error: unknown) => {
          throw failAppliedWait(binder, refs, queuedOp.run_id, writeRunEpoch, writeOwnerId, error);
        });
      const frontQueued: InternalFrontQueuedOperation = {
        run_id: queuedOp.run_id,
        seq: queuedOp.seq,
        applied: (waitOptions?: WriteAppliedWaitOptions): Promise<OperationView> =>
          runApplied(waitOptions),
        appliedWithDeadline: (
          waitDeadline: number,
          waitOptions?: WriteAppliedWaitOptions,
        ): Promise<OperationView> => runApplied(waitOptions, waitDeadline),
      };
      if (typeof queuedOp[ON_SETTLED] === 'function') {
        Object.defineProperty(frontQueued, QUEUED_ON_SETTLED_SYMBOL, {
          value: (listener: (outcome: OperationView | ActionError) => void): (() => void) =>
            queuedOp[ON_SETTLED]!((outcome) => {
              if (outcome instanceof WriteError) {
                listener(writeFailure(outcome));
              } else if (outcome.state === 'applied') {
                listener(outcome);
              } else {
                listener(writeFailure(failedWriteError(outcome)));
              }
            }),
          enumerable: false,
          configurable: true,
          writable: false,
        });
      }
      if (typeof queuedOp[GET_LAST_OPERATION] === 'function') {
        Object.defineProperty(frontQueued, GET_LAST_OPERATION, {
          value: () => queuedOp[GET_LAST_OPERATION]!(),
          enumerable: false,
          configurable: true,
          writable: false,
        });
      }
      return frontQueued;
    },
    (error: unknown) => {
      throw writeFailure(error);
    },
  );
}

/** Internal single-variable enqueue helper that accepts a pre-captured `pinnedTarget` and optional `deadline`. */
export function enqueueFrontSingleVariable(
  low: GuiClient,
  ref: VariableRef,
  value: WriteValue,
  refuse: () => ActionError | null,
  options?: FrontWriteAppliedOptions,
  pinnedTarget: RunTarget | null = copyWriteTarget(options),
  deadline?: number,
): Promise<InternalQueuedWrite> {
  const bad = validateFrontWriteOptions(options);
  if (bad) return Promise.reject(bad);
  if (options?.signal?.aborted) {
    return Promise.reject(
      new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
    );
  }
  if (deadline !== undefined && Date.now() >= deadline) {
    return Promise.reject(
      new ActionError('timeout', 'the write timed out before it was sent', 'refused'),
    );
  }
  const own = refuse();
  if (own) return Promise.reject(own);
  if (options?.targets !== undefined) {
    const validatedTargets = validateWriteTargetsMap(options.targets, [ref.peer]);
    if ('error' in validatedTargets) {
      return Promise.reject(
        new ActionError(
          validatedTargets.error.code ?? 'invalid-argument',
          validatedTargets.error.message,
          'refused',
        ),
      );
    }
  }

  const binder = clientVariableBinder(low);
  const { initiator, callId } = extractWriteInitiator(options);
  const writeRunEpoch = currentRunEpoch(low);
  let writeOwnerId: number | null = null;
  const grouped: Record<string, Record<string, WriteValue>> = {
    [ref.peer]: { [ref.name]: value },
  };

  const enqueuePromise = binder
    ? binder.enqueueExplicit(grouped, {
        pinnedTarget,
        writeOptions: toLowWriteOptions(options),
        deadline,
        signal: options?.signal,
        checkGate: refuse,
        toActionError: writeFailure,
        initiator,
        callId,
        onOwnerAssigned: (ownerId) => {
          writeOwnerId = ownerId;
        },
      })
    : (low.variables.enqueue(grouped, {
        ...(toLowWriteOptions(options) ?? {}),
        ...(pinnedTarget ? { instance: pinnedTarget.instance } : {}),
      }) as Promise<InternalQueuedOperation>);

  const runApplied = (
    queuedOp: InternalQueuedOperation,
    waitOptions?: WriteAppliedWaitOptions,
    waitDeadline?: number,
  ): Promise<WriteResult> =>
    waitFrontApplied(low, queuedOp, waitOptions, waitDeadline).then(
      (operation): WriteResult => {
        const peerResult = operation.peers[ref.peer];
        return {
          run_id: operation.run_id,
          seq: operation.seq,
          peer: ref.peer,
          name: ref.name,
          value,
          applied_at_ms: peerResult?.applied_at_ms ?? null,
          late: peerResult?.late ?? false,
        };
      },
      (error: unknown) => {
        throw failAppliedWait(binder, [ref], queuedOp.run_id, writeRunEpoch, writeOwnerId, error);
      },
    );

  return enqueuePromise.then(
    (queuedOp): InternalQueuedWrite => ({
      run_id: queuedOp.run_id,
      seq: queuedOp.seq,
      peer: ref.peer,
      name: ref.name,
      value,
      applied: (waitOptions?: WriteAppliedWaitOptions): Promise<WriteResult> =>
        runApplied(queuedOp, waitOptions),
      appliedWithDeadline: (
        waitDeadline: number,
        waitOptions?: WriteAppliedWaitOptions,
      ): Promise<WriteResult> => runApplied(queuedOp, waitOptions, waitDeadline),
    }),
    (error: unknown) => {
      throw writeFailure(error);
    },
  );
}

export function makeVariable(
  low: GuiClient,
  ref: VariableRef,
  /** Refuses a write the client must not send (closed, offline, rejected, incompatible). */
  refuse: () => ActionError | null,
  /** What the launcher accepts for a write (see `viewOf`). */
  launcher: Readable<Control>,
  options?: MakeVariableOptions,
): FrontVariable {
  const onError = clientErrorSink(low) ?? rethrowLater;
  const binder = clientVariableBinder(low);
  const batch = clientBatchCoordinator(low);
  const sameVariableView = (a: VariableView | null, b: VariableView | null): boolean => {
    if (!sameData(a, b)) return false;
    if (a === null || b === null) return true;
    return (
      (readVariableViewMeta(a)?.transitionSeq ?? 0) ===
      (readVariableViewMeta(b)?.transitionSeq ?? 0)
    );
  };
  const view = new Writable<VariableView | null>(null, sameVariableView, onError);

  let count = 0;
  let activeWatch: VariableWatch | null = null;
  let stopWatch: (() => void) | null = null;
  let activeWatchPeriod: number | undefined = undefined;
  const subPeriods = new Map<symbol, number | undefined>();
  let stops: (() => void)[] = [];
  let peeked: VariableView | null = null;

  const computeEffectivePeriod = (): number | undefined => {
    if (subPeriods.size === 0) return undefined;
    const defaultPeriod = binder?.defaultWatchPeriodMs() ?? WATCH_PERIOD_MS;
    let best: number | undefined = undefined;
    let hasExplicit = false;
    for (const requested of subPeriods.values()) {
      const effective = requested ?? defaultPeriod;
      if (requested !== undefined) hasExplicit = true;
      if (best === undefined || effective < best) best = effective;
    }
    return hasExplicit ? best : undefined;
  };

  const buildView = (reading?: ReturnType<VariableWatch['value']>): VariableView => {
    if (binder) {
      const bound = binder.snapshotFor(ref, reading);
      const nextView = viewOf(
        bound,
        binder.hasActiveWrite(ref),
        binder.problem(ref),
        launcher.get(),
        {
          run: options?.run?.(),
          peers: low.variables.state.get().peers,
          writePhase: binder.phase(ref),
          pendingValue: binder.pendingLatestValue(ref),
          peerConnected: binder.peerConnectedStatus(ref.peer),
        },
      );
      return attachVariableViewMeta(nextView, {
        run_id: binder.currentRunId(),
        transitionSeq: binder.transitionSeq(ref),
        transitions: binder.transitions(ref),
        reject: (message, initiator, value) => binder.reject(ref, message, initiator, value),
        clearInvalid: () => binder.clearInvalid(ref),
      });
    }
    const once = low.variables.bind(ref, { visible: false });
    try {
      const bound = once.state.get();
      const peerEntry = low.variables.state.get().peers.find((p) => p.name === ref.peer);
      return viewOf(bound, false, null, launcher.get(), {
        run: options?.run?.(),
        peers: low.variables.state.get().peers,
        peerConnected: peerEntry ? peerEntry.connected : null,
      });
    } finally {
      once.close();
    }
  };

  const refresh = (): VariableView | null => {
    if (count === 0) return null;
    const next = buildView(activeWatch?.value(ref));
    if (count === 0) return next;
    view.set(next);
    return view.get() ?? next;
  };

  const onUpstream = (): void => {
    if (count === 0) return;
    if (batch?.isDeferring()) {
      batch.scheduleVariable(refresh);
      return;
    }
    refresh();
  };

  /** Zero-allocation, side-effect-free unsubscribed read; reference-stable (`Object.is`) when unchanged. */
  const peek = (): VariableView => {
    const next = buildView(undefined);
    if (!peeked || !sameVariableView(peeked, next)) peeked = next;
    return peeked;
  };

  const syncWatchPeriod = (): void => {
    if (count === 0) {
      stopWatch?.();
      stopWatch = null;
      activeWatch?.close();
      activeWatch = null;
      activeWatchPeriod = undefined;
      return;
    }
    const desiredPeriod = computeEffectivePeriod();
    if (activeWatch !== null && desiredPeriod === activeWatchPeriod) return;
    // Open the single replacement watch before closing the previous one so WatchRegistry keeps continuity.
    const nextWatch = low.variables.watch(
      [ref],
      desiredPeriod !== undefined ? { periodMs: desiredPeriod } : undefined,
    );
    const nextStop = nextWatch.values.subscribe(onUpstream);
    stopWatch?.();
    activeWatch?.close();
    activeWatch = nextWatch;
    stopWatch = nextStop;
    activeWatchPeriod = desiredPeriod;
  };

  const get = (): VariableView => {
    if (count > 0 && batch?.isDeferring()) {
      return buildView(activeWatch?.value(ref));
    }
    return refresh() ?? peek();
  };

  const subscribe: FrontVariable['subscribe'] = (listener, subOptions) => {
    const { periodMs, signal, immediate } = validateFrontSubscribeOptions(subOptions);
    if (signal?.aborted) {
      return () => undefined;
    }
    const subToken = Symbol('sub');
    subPeriods.set(subToken, periodMs);
    if (count === 0) {
      try {
        count = 1;
        syncWatchPeriod();
        stops = [
          ...(batch ? [batch.trackSubscriber()] : []),
          low.variables.state.subscribe(onUpstream),
          low.session.ready.subscribe(onUpstream),
          low.session.session.subscribe(onUpstream),
          launcher.subscribe(onUpstream),
          ...(binder
            ? [binder.onChange(ref, onUpstream), binder.onCompoundChange(onUpstream)]
            : []),
        ];
        refresh();
      } catch (error) {
        subPeriods.delete(subToken);
        count = 0;
        for (const stop of stops) stop();
        stops = [];
        syncWatchPeriod();
        throw error;
      }
    } else {
      count += 1;
      try {
        syncWatchPeriod();
      } catch (error) {
        subPeriods.delete(subToken);
        count -= 1;
        try {
          syncWatchPeriod();
        } catch {
          // Keep original error if rollback watch sync also throws.
        }
        throw error;
      }
    }
    let done = false;
    const onAbort = () => unsub();
    const off = view.subscribe((v) => {
      if (done || !v) return;
      listener(v);
    });
    const unsub = (): void => {
      if (done) return;
      done = true;
      if (signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore removeEventListener errors during cleanup.
        }
      }
      off();
      subPeriods.delete(subToken);
      count -= 1;
      if (count === 0) {
        for (const stop of stops) stop();
        stops = [];
        syncWatchPeriod();
        view.set(null);
        options?.onIdle?.();
      } else {
        syncWatchPeriod();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (immediate === true) {
      try {
        if (!done) listener(get());
      } catch (error) {
        unsub();
        throw error;
      }
    }
    return unsub;
  };

  const writeLatest = (value: WriteValue, latestOptions?: VariableWriteLatestOptions): void => {
    const validated = validateWriteLatestOptions(latestOptions);
    if (validated.signal?.aborted) return;
    if (refuse() !== null) return;
    const explicitTarget = copyWriteTarget(validated);
    const current = low.session.currentTarget();
    const target =
      explicitTarget ?? (current ? { instance: current.instance, run_id: current.run_id } : null);
    if (target === null) return;
    if (binder) {
      const { initiator, callId } = extractWriteInitiator(latestOptions);
      binder.writeLatest(ref, value, {
        target,
        atMs: validated.atMs,
        late: validated.late,
        signal: validated.signal,
        initiator,
        callId,
      });
    }
  };

  const enqueue = (value: WriteValue, writeOptions?: FrontWriteOptions): Promise<QueuedWrite> =>
    enqueueFrontSingleVariable(low, ref, value, refuse, writeOptions);

  const write = (
    value: WriteValue,
    writeOptions?: FrontWriteAppliedOptions,
  ): Promise<WriteResult> => {
    const bad = validateFrontWriteOptions(writeOptions);
    if (bad) return Promise.reject(bad);
    const deadline = computeWriteDeadline(writeOptions);
    const checkPause = () => {
      const baseErr = refuse();
      if (baseErr) return baseErr;
      if (
        writeOptions?.allowPausedWait !== true &&
        isStationaryPausedBeforeApply(low.session.session.get(), null, writeOptions?.atMs ?? null)
      ) {
        return runPausedError(null, 'refused');
      }
      return null;
    };
    return enqueueFrontSingleVariable(
      low,
      ref,
      value,
      checkPause,
      writeOptions,
      copyWriteTarget(writeOptions),
      deadline,
    ).then((queued) => {
      const waitOpts: WriteAppliedWaitOptions = {
        ...(writeOptions?.allowPausedWait !== undefined
          ? { allowPausedWait: writeOptions.allowPausedWait }
          : {}),
        ...(writeOptions?.signal !== undefined ? { signal: writeOptions.signal } : {}),
      };
      const waitP = queued.appliedWithDeadline
        ? queued.appliedWithDeadline(deadline, waitOpts)
        : queued.applied(waitOpts);
      return waitP.catch((error: unknown) => {
        throw escalatePostPostWriteError(error, queued);
      });
    });
  };

  const handle: FrontVariable = {
    get,
    subscribe,
    writeLatest,
    enqueue,
    write,
    bindRange: (input: RangeInputLike, bindOptions?: BindRangeOptions): (() => void) =>
      bindRangeControl(handle, low, ref, input, bindOptions, onError),
  };

  return handle;
}
