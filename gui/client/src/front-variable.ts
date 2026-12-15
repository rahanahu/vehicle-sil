// One variable as the front door shows it: `client.variable('Engine.engine.throttle')`. The value state, whether it can
// be written and the write status are those of `client.low.variables.bind`; this adds native Promises for `enqueue` and
// `write`, a reason with a sentence for what cannot be written, and a note for a value that is not a live one.
import { type GuiClient, clientErrorSink } from './client';
import {
  ActionError,
  Control,
  FrontQueuedOperation,
  FrontVariable,
  FrontVariableWrites,
  FrontWriteOptions,
  QueuedWrite,
  Reason,
  VariableView,
  WriteResult,
} from './front-types';
import { actionError } from './front-actions';
import { sameData } from './front-compose';
import type { BoundVariable, VariableBinding } from './variable-binding';
import type { ValueCondition, WriteBlock, WriteStatus, WriteValue } from './variable-state';
import { Readable, Writable, rethrowLater } from './values';
import {
  InternalClientVariables,
  InternalQueuedOperation,
  ON_SETTLED,
  OperationView,
  RUN_EPOCH,
  VariableRef,
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  WriteError,
  WriteOptions,
  WriteWaitOptions,
  validateWriteOptions,
  validateWriteWaitOptions,
} from './variables';

const FRONT_WRITE_OPTION_FIELDS = new Set(['atMs', 'late', 'timeoutMs', 'keepalive', 'signal']);
const FRONT_SUBSCRIBE_OPTION_FIELDS = new Set(['periodMs']);

// `launcher` is not here: its sentence is the launcher's own (BoundVariable.launcherReason)
const WHY_BLOCKED: Record<Exclude<WriteBlock, 'launcher'>, string> = {
  'read-only': 'this variable is an output of the ECU: it cannot be written',
  disconnected: 'the connection to the GUI server is down: wait until it is back',
  'not-ready': 'the variables are not available now (no run, or the run has no Control Server)',
  ended: 'the run has ended: start a new one to write again',
  missing: 'this variable is not in the current run: check the names (ECU and variable)',
  'peer-disconnected': 'the ECU is not connected to the Control Server now',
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
  const err = validateWriteOptions(candidate);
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

export interface Track {
  writing: boolean;
  problem: Reason | null;
  writeStatus?: WriteStatus;
}

export interface ExternalWriteTracker {
  onQueued(seq: number): void;
  onApplied(appliedAtMs: number | null): void;
  onWaitFailed(error: unknown): ActionError;
  onFailed(error: unknown): ActionError;
  onRollback(): void;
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
export function viewOf(bound: BoundVariable, track: Track, launcher: Control): VariableView {
  const status = track.writeStatus ?? bound.writeStatus;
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
      track.writing ||
      status.kind === 'sending' ||
      status.kind === 'queued' ||
      bound.pending !== null,
    problem: track.problem ?? failed,
    condition: bound.condition,
    block: bound.block,
    write_status: status,
  };
}

function failedOutcome(operation: OperationView | null): 'refused' | 'unknown' {
  if (!operation) return 'refused';
  if (operation.state === 'unknown' || operation.state === 'mixed') return 'unknown';
  for (const peer of Object.values(operation.peers)) {
    if (
      peer.state === 'unknown' ||
      peer.state === 'applied' ||
      (peer.appliedWrites !== null && peer.appliedWrites > 0)
    ) {
      return 'unknown';
    }
  }
  return 'refused';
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
    return new ActionError(error.code ?? error.kind, error.message, outcome);
  }
  return actionError(error);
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

interface ScopedProblem {
  scope: string;
  reason: Reason;
  binderStatusAtFailure: WriteStatus;
}

export interface VariableEditorBridge {
  subscribeWriteMeta(listener: () => void): () => void;
  viewFor(bound: BoundVariable): VariableView;
}

export interface MakeVariableOptions {
  /** Called synchronously whenever the variable becomes idle (0 subscribers, 0 active writes, 0 bridge listeners). */
  readonly onIdle?: () => void;
}

const editorBridges = new WeakMap<FrontVariable, VariableEditorBridge>();
const externalTrackers = new WeakMap<FrontVariable, (value: WriteValue) => ExternalWriteTracker>();
const variableIdleChecks = new WeakMap<FrontVariable, () => boolean>();

export function isVariableIdle(variable: FrontVariable): boolean {
  return variableIdleChecks.get(variable)?.() ?? true;
}

export function registerVariableIdleCheck(variable: FrontVariable, check: () => boolean): void {
  variableIdleChecks.set(variable, check);
}

export function variableIdleCheckOf(variable: FrontVariable): (() => boolean) | undefined {
  return variableIdleChecks.get(variable);
}

export function beginTrackedVariableWrite(
  variable: FrontVariable,
  value: WriteValue,
): ExternalWriteTracker | undefined {
  return externalTrackers.get(variable)?.(value);
}

export function registerExternalWriteTracker(
  variable: FrontVariable,
  begin: (value: WriteValue) => ExternalWriteTracker,
): void {
  externalTrackers.set(variable, begin);
}

export function externalWriteTrackerOf(
  variable: FrontVariable,
): ((value: WriteValue) => ExternalWriteTracker) | undefined {
  return externalTrackers.get(variable);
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

export function enqueueFrontVariables(
  low: GuiClient,
  grouped: Record<string, Record<string, WriteValue>>,
  refuse: () => ActionError | null,
  lookupVariable: (peer: string, name: string) => FrontVariable | undefined,
  options?: FrontWriteOptions,
): Promise<FrontQueuedOperation> {
  if (options?.signal?.aborted) {
    return Promise.reject(
      new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
    );
  }
  const own = refuse();
  if (own) return Promise.reject(own);

  const trackers: { peer: string; tracker: ExternalWriteTracker }[] = [];
  for (const [peer, peerWrites] of Object.entries(grouped)) {
    for (const [name, value] of Object.entries(peerWrites)) {
      const existing = lookupVariable(peer, name);
      const tracker = existing ? beginTrackedVariableWrite(existing, value) : undefined;
      if (tracker) trackers.push({ peer, tracker });
      const refusedAfterTrack =
        refuse() ??
        (options?.signal?.aborted
          ? new ActionError('aborted', 'the write was aborted before it was sent', 'refused')
          : null);
      if (refusedAfterTrack) {
        for (const { tracker: activeTracker } of trackers) activeTracker.onRollback();
        return Promise.reject(refusedAfterTrack);
      }
    }
  }

  const settleFromOperation = (operation: OperationView) => {
    for (const { peer, tracker } of trackers) {
      const peerResult = Object.hasOwn(operation.peers, peer) ? operation.peers[peer] : undefined;
      if (operation.state === 'applied' || peerResult?.state === 'applied') {
        tracker.onApplied(peerResult?.appliedAtMs ?? null);
      } else {
        const code =
          peerResult && peerResult.state !== 'applied' ? peerResult.state : operation.state;
        tracker.onFailed(
          new WriteError(
            'failed',
            peerResult?.reason ?? 'write operation did not apply',
            code,
            operation,
          ),
        );
      }
    }
  };

  return low.variables.enqueue(grouped, toLowWriteOptions(options)).then(
    (queuedOp): FrontQueuedOperation => {
      for (const { tracker } of trackers) tracker.onQueued(queuedOp.seq);
      const internal = queuedOp as InternalQueuedOperation;
      const hasSettledHook = typeof internal[ON_SETTLED] === 'function';
      internal[ON_SETTLED]?.((outcome) => {
        if (outcome instanceof WriteError) {
          for (const { tracker } of trackers) tracker.onFailed(outcome);
        } else {
          settleFromOperation(outcome);
        }
      });
      return {
        session: queuedOp.session,
        seq: queuedOp.seq,
        applied: (waitOptions?: WriteWaitOptions): Promise<OperationView> => {
          const badWait = validateFrontWaitOptions(waitOptions);
          if (badWait) return Promise.reject(badWait);
          return queuedOp.applied(waitOptions).then(
            (operation) => {
              if (!hasSettledHook) settleFromOperation(operation);
              return operation;
            },
            (error: unknown) => {
              if (!hasSettledHook) {
                for (const { tracker } of trackers) tracker.onFailed(error);
              }
              throw writeFailure(error);
            },
          );
        },
      };
    },
    (error: unknown) => {
      for (const { tracker } of trackers) tracker.onFailed(error);
      throw writeFailure(error);
    },
  );
}

export function variableEditorBridge(variable: FrontVariable): VariableEditorBridge | undefined {
  return editorBridges.get(variable);
}

export function registerVariableEditorBridge(
  variable: FrontVariable,
  bridge: VariableEditorBridge,
): void {
  editorBridges.set(variable, bridge);
}

export function makeVariable(
  low: GuiClient,
  ref: VariableRef,
  /** Refuses a write the client must not send (the connection is refused, or the versions differ). */
  refuse: () => ActionError | null,
  /** What the launcher accepts for a write (see `viewOf`). */
  launcher: Readable<Control>,
  options?: MakeVariableOptions,
): FrontVariable {
  const onError = clientErrorSink(low) ?? rethrowLater;
  const active = new Map<symbol, { scope: string; status: WriteStatus }>();
  let latestToken: symbol | null = null;
  let settledStatus: {
    scope: string;
    status: WriteStatus;
    binderStatusAtSettle: WriteStatus;
  } | null = null;
  let lastProblem: ScopedProblem | null = null;
  const track = new Writable<Track>({ writing: false, problem: null }, sameData, onError);
  let binding: VariableBinding | null = null;
  let count = 0;
  let bridgeListeners = 0;
  let stops: (() => void)[] = [];

  const currentScope = (): string => {
    const vars = low.variables as InternalClientVariables & {
      runEpoch?(): number;
    };
    const epoch = vars[RUN_EPOCH]?.() ?? vars.runEpoch?.() ?? low.session?.currentInstance?.() ?? 0;
    return `${epoch}:${vars.state.get().session ?? ''}`;
  };

  const currentBinderStatus = (): WriteStatus => {
    if (binding) return binding.state.get().writeStatus;
    const once = low.variables.bind(ref, { visible: false });
    try {
      return once.state.get().writeStatus;
    } finally {
      once.close();
    }
  };

  const computeTrack = (): Track => {
    const scope = currentScope();
    for (const [token, entry] of [...active]) {
      if (entry.scope !== scope) active.delete(token);
    }
    if (settledStatus !== null || lastProblem !== null) {
      const realBinderStatus = binding ? binding.state.get().writeStatus : currentBinderStatus();
      if (
        settledStatus !== null &&
        (settledStatus.scope !== scope || realBinderStatus !== settledStatus.binderStatusAtSettle)
      ) {
        settledStatus = null;
      }
      if (
        lastProblem !== null &&
        (lastProblem.scope !== scope || realBinderStatus !== lastProblem.binderStatusAtFailure)
      ) {
        lastProblem = null;
      }
    }
    let writeStatus: WriteStatus | undefined;
    if (latestToken !== null && active.has(latestToken)) {
      writeStatus = active.get(latestToken)!.status;
    } else if (active.size > 0) {
      const entries = [...active.values()];
      writeStatus = entries[entries.length - 1]!.status;
    } else if (settledStatus !== null) {
      writeStatus = settledStatus.status;
    }
    return writeStatus !== undefined
      ? { writing: active.size > 0, problem: lastProblem?.reason ?? null, writeStatus }
      : { writing: active.size > 0, problem: lastProblem?.reason ?? null };
  };

  const syncTrack = () => {
    track.set(computeTrack());
  };

  const setProblemForScope = (writeScope: string, failure: ActionError) => {
    if (currentScope() !== writeScope) return;
    lastProblem = {
      scope: writeScope,
      reason: { code: failure.code, message: failure.message },
      binderStatusAtFailure: currentBinderStatus(),
    };
  };

  const clearProblemForScope = (writeScope: string) => {
    if (lastProblem && lastProblem.scope === writeScope) {
      lastProblem = null;
    }
  };

  const view = new Writable<VariableView | null>(null, sameData, onError);

  const isIdle = (): boolean => {
    if (count > 0 || bridgeListeners > 0) return false;
    const scope = currentScope();
    for (const entry of active.values()) {
      if (entry.scope === scope) return false;
    }
    if (settledStatus !== null && settledStatus.scope === scope) return false;
    if (lastProblem !== null && lastProblem.scope === scope) return false;
    return true;
  };

  const notifyIdleIfNeeded = (): void => {
    if (options?.onIdle && isIdle()) {
      options.onIdle();
    }
  };

  const refresh = (): VariableView | null => {
    if (!binding) return null;
    const bound = binding.state.get();
    const currentTrack = computeTrack();
    track.set(currentTrack);
    const next = viewOf(bound, track.get(), launcher.get());
    if (!binding) return next;
    view.set(next);
    return view.get() ?? next;
  };

  /** The view without anyone subscribed: no values are asked for. The same object while nothing changed. */
  let peeked: VariableView | null = null;
  const peek = (): VariableView => {
    const once = low.variables.bind(ref, { visible: false });
    try {
      const bound = once.state.get();
      const currentTrack = computeTrack();
      track.set(currentTrack);
      const next = viewOf(bound, track.get(), launcher.get());
      if (!peeked || !sameData(peeked, next)) peeked = next;
      return peeked;
    } finally {
      once.close();
    }
  };

  const get = (): VariableView => refresh() ?? peek();
  const subscribe: FrontVariable['subscribe'] = (listener, options) => {
    const { periodMs } = validateFrontSubscribeOptions(options);
    const subWatch = low.variables.watch([ref], periodMs !== undefined ? { periodMs } : undefined);
    if (count === 0) {
      try {
        binding = low.variables.bind(ref, { periodMs: WATCH_PERIOD_MS_MAX });
        stops = [
          binding.state.subscribe(refresh),
          low.variables.state.subscribe(refresh),
          track.subscribe(refresh),
          launcher.subscribe(refresh),
        ];
        count = 1;
        refresh();
      } catch (error) {
        for (const stop of stops) stop();
        stops = [];
        binding?.close();
        binding = null;
        count = 0;
        subWatch.close();
        throw error;
      }
    } else {
      count += 1;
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
      subWatch.close();
      if (--count === 0) {
        for (const stop of stops) stop();
        stops = [];
        binding?.close();
        binding = null;
        view.set(null);
        notifyIdleIfNeeded();
      }
    };
  };

  const enqueue = (value: WriteValue, options?: FrontWriteOptions): Promise<QueuedWrite> => {
    const bad = validateFrontWriteOptions(options);
    if (bad) return Promise.reject(bad);
    if (options?.signal?.aborted) {
      return Promise.reject(
        new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
      );
    }
    const own = refuse();
    if (own) return Promise.reject(own);

    const tracker = beginWriteTracker(value);
    const refusedAfterTrack =
      refuse() ??
      (options?.signal?.aborted
        ? new ActionError('aborted', 'the write was aborted before it was sent', 'refused')
        : null);
    if (refusedAfterTrack) {
      tracker.onRollback();
      return Promise.reject(refusedAfterTrack);
    }
    return low.variables
      .enqueue({ [ref.peer]: { [ref.name]: value } }, toLowWriteOptions(options))
      .then(
        (queuedOp): QueuedWrite => {
          tracker.onQueued(queuedOp.seq);
          const internal = queuedOp as InternalQueuedOperation;
          const hasSettledHook = typeof internal[ON_SETTLED] === 'function';
          internal[ON_SETTLED]?.((outcome) => {
            if (outcome instanceof WriteError) {
              tracker.onFailed(outcome);
            } else {
              const peerResult = Object.hasOwn(outcome.peers, ref.peer)
                ? outcome.peers[ref.peer]
                : undefined;
              if (outcome.state === 'applied' || peerResult?.state === 'applied') {
                tracker.onApplied(peerResult?.appliedAtMs ?? null);
              } else {
                const code =
                  peerResult && peerResult.state !== 'applied' ? peerResult.state : outcome.state;
                tracker.onFailed(
                  new WriteError(
                    'failed',
                    peerResult?.reason ?? 'write operation did not apply',
                    code,
                    outcome,
                  ),
                );
              }
            }
          });
          return {
            session: queuedOp.session,
            seq: queuedOp.seq,
            peer: ref.peer,
            name: ref.name,
            value,
            applied: (waitOptions?: WriteWaitOptions): Promise<WriteResult> => {
              const badWait = validateFrontWaitOptions(waitOptions);
              if (badWait) return Promise.reject(badWait);
              return queuedOp.applied(waitOptions).then(
                (operation): WriteResult => {
                  const peerResult = operation.peers[ref.peer];
                  if (!hasSettledHook) tracker.onApplied(peerResult?.appliedAtMs ?? null);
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
                  throw hasSettledHook ? tracker.onWaitFailed(error) : tracker.onFailed(error);
                },
              );
            },
          };
        },
        (error: unknown) => {
          throw tracker.onFailed(error);
        },
      );
  };

  const beginWriteTracker = (value: WriteValue): ExternalWriteTracker => {
    const writeScope = currentScope();
    const token = Symbol('write');
    let settled = false;
    const prevLatestToken = latestToken;
    const prevLastProblem = lastProblem;
    const prevSettledStatus = settledStatus;
    latestToken = token;
    active.set(token, { scope: writeScope, status: { kind: 'sending' } });
    lastProblem = null;
    settledStatus = null;
    syncTrack();
    return {
      onQueued: (seq: number) => {
        if (settled) return;
        const entry = active.get(token);
        if (entry && currentScope() === writeScope) {
          entry.status = { kind: 'queued', seq, value };
          syncTrack();
        }
      },
      onApplied: (appliedAtMs: number | null) => {
        if (settled) return;
        settled = true;
        const removed = active.delete(token);
        clearProblemForScope(writeScope);
        if (latestToken === token && currentScope() === writeScope) {
          settledStatus = {
            scope: writeScope,
            status: { kind: 'applied', atMs: appliedAtMs },
            binderStatusAtSettle: currentBinderStatus(),
          };
        }
        if (removed || latestToken === token || lastProblem === null) syncTrack();
        notifyIdleIfNeeded();
      },
      onWaitFailed: (error: unknown): ActionError => {
        const failure = writeFailure(error);
        if (!settled) {
          setProblemForScope(writeScope, failure);
          syncTrack();
        }
        return failure;
      },
      onFailed: (error: unknown): ActionError => {
        const failure = writeFailure(error);
        if (settled) return failure;
        settled = true;
        active.delete(token);
        setProblemForScope(writeScope, failure);
        if (latestToken === token && currentScope() === writeScope) {
          const status: WriteStatus =
            error instanceof WriteError
              ? { kind: error.kind, message: error.message, code: error.code }
              : {
                  kind: failure.outcome === 'unknown' ? 'no-answer' : 'refused',
                  message: failure.message,
                  code: failure.code,
                };
          settledStatus = {
            scope: writeScope,
            status,
            binderStatusAtSettle: currentBinderStatus(),
          };
        }
        syncTrack();
        notifyIdleIfNeeded();
        return failure;
      },
      onRollback: () => {
        if (settled) return;
        settled = true;
        active.delete(token);
        if (latestToken === token) {
          latestToken = prevLatestToken;
          lastProblem = prevLastProblem;
          settledStatus = prevSettledStatus;
        }
        syncTrack();
        notifyIdleIfNeeded();
      },
    };
  };

  const frontVar: FrontVariable = {
    get,
    subscribe,
    enqueue,
    write: (value: WriteValue, options?: FrontWriteOptions): Promise<WriteResult> =>
      enqueue(value, options).then((queued) =>
        queued.applied({
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        }),
      ),
  };
  registerExternalWriteTracker(frontVar, beginWriteTracker);
  registerVariableIdleCheck(frontVar, isIdle);
  registerVariableEditorBridge(frontVar, {
    subscribeWriteMeta: (listener) => {
      bridgeListeners += 1;
      const stopTrack = track.subscribe(listener);
      const stopLauncher = launcher.subscribe(listener);
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        stopTrack();
        stopLauncher();
        bridgeListeners -= 1;
        notifyIdleIfNeeded();
      };
    },
    viewFor: (bound) => {
      const nextTrack = computeTrack();
      track.set(nextTrack);
      return viewOf(bound, nextTrack, launcher.get());
    },
  });
  return frontVar;
}
