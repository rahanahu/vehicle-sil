// One variable as the front door shows it: `client.variable('Engine.engine.throttle')`. The value state, whether it can
// be written, write serialization, compound exclusion, and write status come from the single GuiClient-owned
// `VariableBinder` (zero shadow write state, single upstream VariableWatch, zero-allocation unsubscribed get()).
import { type GuiClient, clientErrorSink, clientVariableBinder } from './client';
import {
  ActionError,
  Control,
  FrontQueuedOperation,
  FrontVariable,
  FrontVariableWrites,
  FrontWriteAppliedOptions,
  FrontWriteOptions,
  QueuedWrite,
  Reason,
  VariableView,
  WriteResult,
} from './front-types';
import { actionError } from './front-actions';
import { onItsWay, sameData } from './front-compose';
import type { RunTarget } from './session';
import { isHolding, isRunActive, type SessionView } from './session-state';
import type { BoundVariable } from './variable-binding';
import type { ValueCondition, WriteBlock, WriteValue } from './variable-state';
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
  VariableRef,
  VariableWatch,
  WATCH_PERIOD_MS,
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  WRITE_TIMEOUT_MS,
  WriteError,
  WriteOptions,
  validateWriteOptions,
  validateWriteWaitOptions,
} from './variables';
import { TIMER_MAX_MS } from './variables-types';
import { failedWriteError } from './variables-wire';
import { failedOutcome } from './write-outcome';

const FRONT_WRITE_OPTION_FIELDS = new Set([
  'target',
  'atMs',
  'late',
  'timeoutMs',
  'allowPausedWait',
  'keepalive',
  'signal',
]);
const FRONT_SUBSCRIBE_OPTION_FIELDS = new Set(['periodMs']);

// `launcher` is not here: its sentence is the launcher's own (BoundVariable.launcherReason)
const WHY_BLOCKED: Record<Exclude<WriteBlock, 'launcher'>, string> = {
  'read-only': 'this variable is an output of the ECU: it cannot be written',
  disconnected: 'the connection to the GUI server is down: wait until it is back',
  'not-ready': 'the variables are not available now (no run, or the run has no Control Server)',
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
        message: 'the variables are not available now (no run, or the run has no Control Server)',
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
          message: 'reading the values keeps failing: the value may be out of date',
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
export function copyWriteTarget(options?: FrontWriteOptions): RunTarget | null {
  const target = options?.target;
  if (!target) return null;
  return { instance: target.instance, run_id: target.run_id };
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
  const target = candidate['target'];
  if (target !== undefined) {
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
  }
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

export function validateFrontWaitOptions(options: unknown): ActionError | null {
  const err = validateWriteWaitOptions(options);
  return err ? new ActionError(err.code ?? 'invalid-argument', err.message, 'refused') : null;
}

export function validateFrontSubscribeOptions(options: unknown): { periodMs?: number } {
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
  return periodMs !== undefined ? { periodMs } : {};
}

function whyOf(bound: BoundVariable, launcher: Control): Reason | null {
  if (bound.block === null) return launcher.reason;
  // bind sets launcherReason whenever block is `launcher`
  if (bound.block === 'launcher') return bound.launcherReason ?? launcher.reason;
  return { code: bound.block, message: WHY_BLOCKED[bound.block] };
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
): VariableView {
  const status = bound.writeStatus;
  const failed =
    status.kind === 'invalid' || status.kind === 'dropped' || 'code' in status
      ? ({
          code: 'code' in status && status.code ? status.code : status.kind,
          message: status.message,
        } as Reason)
      : null;
  return {
    info: bound.info ?? null,
    value: bound.reading?.value ?? null,
    text: textOf(bound),
    unit: bound.info?.unit ?? '',
    min: bound.info?.min ?? null,
    max: bound.info?.max ?? null,
    step: bound.info?.step ?? null,
    sim_ms: bound.reading?.sampleMs ?? null,
    stale: bound.condition.kind === 'stale',
    note: noteOf(bound.condition),
    availability: bound.availability,
    can_write: bound.block === null && launcher.ok,
    why: whyOf(bound, launcher),
    writing:
      activeWriting ||
      status.kind === 'sending' ||
      status.kind === 'queued' ||
      bound.pending !== null,
    problem: problem ?? failed,
    condition: bound.condition,
    block: bound.block,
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
export function computeWriteDeadline(options?: FrontWriteOptions): number {
  const budgetMs = Math.min(options?.timeoutMs ?? WRITE_TIMEOUT_MS, TIMER_MAX_MS);
  return Date.now() + budgetMs;
}

/**
 * Escalates uncertain post-POST `queued.applied()` failures (`run-paused`, `aborted`, `timeout`,
 * `disconnected`, `closed`, `no-answer`) to `outcome: 'unknown'` while always preserving `err.operation`.
 * Confirmed zero-applied ECU settlements (e.g. `late`, `rejected` with `appliedWrites === 0`) keep `'refused'`.
 */
export function escalatePostPostWriteError(
  error: unknown,
  queued: { readonly session: string; readonly seq: number },
): ActionError {
  const err = writeFailure(error);
  const op: OperationView = err.operation ?? {
    session: queued.session,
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
  waitOptions?: FrontWriteAppliedOptions,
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
      session: queuedOp.session,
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

export function toLowWriteOptions(options?: FrontWriteOptions): WriteOptions | undefined {
  if (!options) return undefined;
  const out: WriteOptions = {};
  if (options.atMs !== undefined) out.atMs = options.atMs;
  if (options.late !== undefined) out.late = options.late;
  if (options.timeoutMs !== undefined) out.timeoutMs = options.timeoutMs;
  if (options.keepalive !== undefined) out.keepalive = options.keepalive;
  if (options.signal !== undefined) out.signal = options.signal;
  return out;
}

export interface MakeVariableOptions {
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

export function normalizeFrontVariableWrites(
  writes: FrontVariableWrites,
): Record<string, Record<string, WriteValue>> {
  if (typeof writes !== 'object' || writes === null || Array.isArray(writes)) {
    throw new ActionError(
      'invalid-argument',
      'writes must be an object mapping "Peer.variable" or peer -> { variable: value }',
      'refused',
    );
  }
  const grouped: Record<string, Record<string, WriteValue>> = Object.create(null) as Record<
    string,
    Record<string, WriteValue>
  >;
  let count = 0;
  const addWrite = (peer: string, name: string, val: unknown) => {
    if (peer.length === 0 || name.length === 0) {
      throw new ActionError(
        'invalid-argument',
        'variable write requires non-empty peer and variable names',
        'refused',
      );
    }
    if (
      (typeof val !== 'number' && typeof val !== 'boolean' && typeof val !== 'string') ||
      (typeof val === 'number' && !Number.isFinite(val))
    ) {
      throw new ActionError(
        'invalid-argument',
        `value for '${peer}.${name}' must be a finite number, boolean, or string`,
        'refused',
      );
    }
    let peerMap = Object.hasOwn(grouped, peer) ? grouped[peer] : undefined;
    if (!peerMap) {
      peerMap = Object.create(null) as Record<string, WriteValue>;
      grouped[peer] = peerMap;
    }
    if (Object.hasOwn(peerMap, name)) {
      throw new ActionError(
        'invalid-argument',
        `duplicate write for '${peer}.${name}' in the same batch`,
        'refused',
      );
    }
    peerMap[name] = val;
    count += 1;
  };

  for (const [key, entry] of Object.entries(writes as Record<string, unknown>)) {
    if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      const innerEntries = Object.entries(entry as Record<string, unknown>);
      if (innerEntries.length === 0) {
        throw new ActionError(
          'invalid-argument',
          `peer '${key}' has no variable writes`,
          'refused',
        );
      }
      for (const [varName, val] of innerEntries) {
        addWrite(key, varName, val);
      }
    } else {
      const ref = refOf(key);
      addWrite(ref.peer, ref.name, entry);
    }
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

export interface InternalFrontQueuedOperation extends FrontQueuedOperation {
  /** Internal deadline-aware apply wait used by `front.writeVariables()` to share a single monotonic budget. */
  appliedWithDeadline?(
    deadline: number,
    options?: FrontWriteAppliedOptions,
  ): Promise<OperationView>;
}

export interface InternalQueuedWrite extends QueuedWrite {
  /** Internal deadline-aware apply wait used by `variable.write()` to share a single monotonic budget. */
  appliedWithDeadline?(deadline: number, options?: FrontWriteAppliedOptions): Promise<WriteResult>;
}

export function enqueueFrontVariables(
  low: GuiClient,
  grouped: Record<string, Record<string, WriteValue>>,
  refuse: () => ActionError | null,
  options?: FrontWriteOptions,
  pinnedTarget: RunTarget | null = copyWriteTarget(options),
  deadline?: number,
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

  const binder = clientVariableBinder(low);
  const enqueuePromise = binder
    ? binder.enqueueExplicit(grouped, {
        pinnedTarget,
        writeOptions: toLowWriteOptions(options),
        deadline,
        signal: options?.signal,
        checkGate: refuse,
        toActionError: writeFailure,
      })
    : (low.variables.enqueue(grouped, {
        ...(toLowWriteOptions(options) ?? {}),
        ...(pinnedTarget ? { instance: pinnedTarget.instance } : {}),
      }) as Promise<InternalQueuedOperation>);

  return enqueuePromise.then(
    (queuedOp): InternalFrontQueuedOperation => ({
      session: queuedOp.session,
      seq: queuedOp.seq,
      applied: (waitOptions?: FrontWriteAppliedOptions): Promise<OperationView> =>
        waitFrontApplied(low, queuedOp, waitOptions),
      appliedWithDeadline: (
        waitDeadline: number,
        waitOptions?: FrontWriteAppliedOptions,
      ): Promise<OperationView> => waitFrontApplied(low, queuedOp, waitOptions, waitDeadline),
    }),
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
  options?: FrontWriteOptions,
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

  const binder = clientVariableBinder(low);
  const writeRunEpoch = currentRunEpoch(low);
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
      })
    : (low.variables.enqueue(grouped, {
        ...(toLowWriteOptions(options) ?? {}),
        ...(pinnedTarget ? { instance: pinnedTarget.instance } : {}),
      }) as Promise<InternalQueuedOperation>);

  const runApplied = (
    queuedOp: InternalQueuedOperation,
    waitOptions?: FrontWriteAppliedOptions,
    waitDeadline?: number,
  ): Promise<WriteResult> =>
    waitFrontApplied(low, queuedOp, waitOptions, waitDeadline).then(
      (operation): WriteResult => {
        const peerResult = operation.peers[ref.peer];
        return {
          session: operation.session,
          seq: operation.seq,
          peer: ref.peer,
          name: ref.name,
          value,
          appliedAtMs: peerResult?.appliedAtMs ?? null,
          late: peerResult?.late ?? false,
        };
      },
      (error: unknown) => {
        const failure = writeFailure(error);
        binder?.recordWaitProblem(ref, queuedOp.session, writeRunEpoch, {
          code: failure.code,
          message: failure.message,
        });
        throw failure;
      },
    );

  return enqueuePromise.then(
    (queuedOp): InternalQueuedWrite => ({
      session: queuedOp.session,
      seq: queuedOp.seq,
      peer: ref.peer,
      name: ref.name,
      value,
      applied: (waitOptions?: FrontWriteAppliedOptions): Promise<WriteResult> =>
        runApplied(queuedOp, waitOptions),
      appliedWithDeadline: (
        waitDeadline: number,
        waitOptions?: FrontWriteAppliedOptions,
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
  const view = new Writable<VariableView | null>(null, sameData, onError);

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
      return viewOf(bound, binder.hasActiveWrite(ref), binder.problem(ref), launcher.get());
    }
    const once = low.variables.bind(ref, { visible: false });
    try {
      const bound = once.state.get();
      return viewOf(bound, false, null, launcher.get());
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

  /** Zero-allocation, side-effect-free unsubscribed read; reference-stable (`Object.is`) when unchanged. */
  const peek = (): VariableView => {
    const next = buildView(undefined);
    if (!peeked || !sameData(peeked, next)) peeked = next;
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
    const nextStop = nextWatch.values.subscribe(refresh);
    stopWatch?.();
    activeWatch?.close();
    activeWatch = nextWatch;
    stopWatch = nextStop;
    activeWatchPeriod = desiredPeriod;
  };

  const get = (): VariableView => refresh() ?? peek();

  const subscribe: FrontVariable['subscribe'] = (listener, subOptions) => {
    const { periodMs } = validateFrontSubscribeOptions(subOptions);
    const subToken = Symbol('sub');
    subPeriods.set(subToken, periodMs);
    if (count === 0) {
      try {
        count = 1;
        syncWatchPeriod();
        stops = [
          low.variables.state.subscribe(refresh),
          low.session.ready.subscribe(refresh),
          low.session.session.subscribe(refresh),
          launcher.subscribe(refresh),
          ...(binder ? [binder.onChange(ref, refresh), binder.onCompoundChange(refresh)] : []),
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
      syncWatchPeriod();
    }
    let done = false;
    const off = view.subscribe((v) => {
      if (done || !v) return;
      listener(v);
    });
    return () => {
      if (done) return;
      done = true;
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
  };

  const enqueue = (value: WriteValue, writeOptions?: FrontWriteOptions): Promise<QueuedWrite> =>
    enqueueFrontSingleVariable(low, ref, value, refuse, writeOptions);

  return {
    get,
    subscribe,
    enqueue,
    write: (value: WriteValue, writeOptions?: FrontWriteOptions): Promise<WriteResult> => {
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
        const waitOpts: FrontWriteAppliedOptions = {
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
    },
  };
}
