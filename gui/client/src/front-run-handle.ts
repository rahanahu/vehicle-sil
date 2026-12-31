import { clientBatchCoordinator, clientPartsOf, registerObservableBatch } from './client';
// Run lifecycle registry, RunHandle, RunVariable, and start() (v0.13.0 PR4a).
// Single-source-of-truth authority: SessionFeed commits transitions atomically (including superseded
// same-batch sessions); HTTP Ack never overwrites current; bounded O(1) memory retention.
import type { GuiClient, RunLifecycleGate } from './client';
import {
  FrontActions,
  type WaitSyncResult,
  actionError,
  guardedTimeOptions,
  validateRunActionOptions,
} from './front-actions';
import { Snapshot, linkOf, linkProblem, resultFor, sameData, simMsOf } from './front-compose';
import { bindRangeControl } from './front-range';
import { preserveWriteInitiator } from './variable-binding-types';
import {
  runQueryCanWindow,
  runReadSnapshot,
  runStartPeer,
  runStepAndRead,
  runStopPeer,
  type RunOpsContext,
} from './front-run-ops';
import type { HttpTransport } from './http';
import { validateXlExpectation } from './front-outside';
import { launchStartGuard, type LaunchStartGuard } from './launch-owner';
import { isActiveRunState, parseStagedParameters, validateStagedBatchForRun } from './front-staged';
import {
  type AbortSignalLike,
  ActionError,
  copyLaunchIntent,
  readStartPaused,
  type BindRangeOptions,
  type CanFramesWindowFilter,
  type CanJ1939WindowFilter,
  type CanWindowFilter,
  type CanWindowRange,
  type CanWindowResult,
  type FlatVariableWrites,
  type Front,
  type FrontClock,
  type FrontPeerStartOptions,
  type FrontPeerStopOptions,
  type FrontQueuedOperation,
  type FrontResult,
  type FrontRun,
  type FrontStatus,
  type FrontVariable,
  type Intent,
  type PeerStartOptions,
  type PeerStartResult,
  type PeerStopOptions,
  type PeerStopResult,
  type PropOf,
  type QueryWindowOptions,
  type QueuedWrite,
  type RangeInputLike,
  type ReadSnapshotResult,
  type Reason,
  type RunActionOptions,
  type RunHandle,
  type RunHandleState,
  type RunHandleStatus,
  type RunReadyOptions,
  type RunStartOptions,
  type RunState,
  type RunVariable,
  type RunVariableWriteLatestOptions,
  type RunWriteAppliedOptions,
  type RunWriteOptions,
  type StepAndReadInput,
  type StepAndReadResult,
  type TimeActionOptions,
  type UntilOptions,
  type VariableRefMap,
  type VariableSubscribeOptions,
  type VariableView,
  type WriteResult,
  type XlExpectation,
} from './front-types';
import {
  enqueueFrontVariables,
  refOf,
  validateFrontSubscribeOptions,
  validateFrontWriteOptions,
  validateWriteLatestOptions,
} from './front-variable';
import {
  type CloseWaitHook,
  TIMER_MAX_MS,
  toFailIfError,
  validateUntilOptions,
  withAbortSignal,
} from './front-wait';
import type { RunAck, RunStartCondition } from './protocol';
import {
  type CommittedRunTransition,
  type RunTarget,
  type SessionFeed,
  sameOptionalRunTarget,
  sameRunTarget,
} from './session';
import { type SessionView, isRunActive, runOutcome } from './session-state';
import {
  type ErrorSink,
  type Readable,
  type SubscribeOptions,
  Writable,
  subscribeReadable,
} from './values';
import { IDLE_WRITE_STATUS, type WriteValue } from './variable-state';
import {
  type InternalQueuedOperation,
  GET_LAST_OPERATION,
  type OperationView,
  type VariableRef,
  capturePeerTargets,
  isAbortSignalLike,
} from './variables';

const RUN_START_OPTION_FIELDS = new Set([
  'file',
  'expect_xl',
  'parameters',
  'waitUntil',
  'signal',
  'timeoutMs',
]);

const RUN_READY_OPTION_FIELDS = new Set(['timeoutMs', 'signal', 'failIf', 'waitForVariables']);

const TIMELINE_SIGNAL_OPTION_FIELDS = new Set(['signal']);

interface ObservedRunSnapshot {
  readonly target: RunTarget;
  file: string | null;
  state: RunState;
  terminalState: 'ended' | 'crashed' | null;
  terminalResult: FrontResult | null;
  timeline_url: string | null;
  sim_ms: number | null;
  paused: boolean;
  recordedCan: boolean | null;
}

interface PendingStartObservation {
  readonly baseline: RunStartCondition;
  ack: RunAck | null;
  firstObserved: ObservedRunSnapshot | null;
  matchedObserved: ObservedRunSnapshot | null;
  sawOtherTargetAfterBaseline: boolean;
  sawDifferentInstance: boolean;
  onUpdate: () => void;
}

function copyTarget(t: RunTarget): RunTarget {
  return { instance: t.instance, run_id: t.run_id };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeLifecycleDetail(
  target: RunTarget | null,
  stage: string,
  seq?: number,
): Record<string, unknown> {
  return {
    ...(target
      ? { target: copyTarget(target), instance: target.instance, run_id: target.run_id }
      : {}),
    stage,
    ...(seq !== undefined ? { seq } : {}),
  };
}

type FreshStartPhase =
  'hold-step0' | 'stage-write' | 'resume-send' | 'paused-ready' | 'normal-ready';

interface FreshStartEvalContext {
  readonly signal: AbortSignalLike | undefined;
  readonly stage: string;
  readonly stagedSeq?: number;
  readonly stagedOperation?: FrontQueuedOperation;
  readonly sawHolding?: boolean;
  readonly sawRealPaused?: boolean;
  readonly allowPrePausedTransition?: boolean;
  readonly terminalState?: 'ended' | 'crashed' | null;
  readonly terminalResult?: FrontResult | null;
}

type FreshStartEvalResult =
  | { readonly kind: 'pass'; readonly session: SessionView }
  | { readonly kind: 'wait'; readonly reason: string }
  | {
      readonly kind: 'fail';
      readonly code: string;
      readonly message: string;
      readonly record: boolean;
      readonly extraDetail?: Record<string, unknown>;
    };

function phaseRequiresHolding(phase: FreshStartPhase): boolean {
  return (
    phase === 'hold-step0' ||
    phase === 'stage-write' ||
    phase === 'resume-send' ||
    phase === 'paused-ready'
  );
}

function phaseIsStep0(phase: FreshStartPhase): boolean {
  return phase === 'hold-step0' || phase === 'stage-write' || phase === 'resume-send';
}

function readLatestOperation(queued: FrontQueuedOperation, runId: string): OperationView {
  const internal = queued as unknown as InternalQueuedOperation;
  const op = internal[GET_LAST_OPERATION]?.();
  if (op && op.run_id === runId && op.seq === queued.seq) {
    return op;
  }
  return unknownOperationView(runId, queued.seq);
}

function unknownOperationView(runId: string, seq: number): OperationView {
  return {
    run_id: runId,
    seq,
    state: 'unknown',
    done: false,
    peers: {},
  };
}

function extractRecordedCan(session: SessionView): boolean | null {
  if (session.intent?.record_can !== undefined) {
    return Boolean(session.intent.record_can);
  }
  if (session.can && session.can.state !== 'off') {
    return true;
  }
  if (session.can?.reason === 'not-requested') {
    return false;
  }
  return null;
}

function extractSessionSnapshot(instance: string, session: SessionView): ObservedRunSnapshot {
  const outcome = runOutcome(session);
  const state: RunState = (() => {
    if (outcome === 'crashed') return 'crashed';
    if (outcome === 'ended' || outcome === 'finishing') return 'ended';
    const ls = session.launcherState;
    if (outcome === 'stopping' || outcome === 'forcing' || (ls?.stop?.requests ?? 0) > 0) {
      return 'stopping';
    }
    const phase = ls?.phase || session.phase;
    switch (phase) {
      case null:
      case 'checking':
      case 'starting':
        return 'starting';
      case 'waiting':
        return ls?.holding === true ? 'paused' : 'waiting';
      case 'stopping':
      case 'ended':
        return 'stopping';
      default:
        return ls?.paused === true ? 'paused' : 'running';
    }
  })();
  const terminalState: 'ended' | 'crashed' | null =
    state === 'ended' || state === 'crashed' ? state : null;
  const fakeSnap = {
    connection: 'open' as const,
    failures: 0,
    closedBefore: false,
    rejected: false,
    incompatible: null,
    ready: true,
    instance,
    session,
    allowed: null,
    limits: {} as Snapshot['limits'],
    busy: new Set(),
  } as Snapshot;
  const terminalResult = terminalState !== null ? resultFor(fakeSnap, terminalState) : null;
  return {
    target: { instance, run_id: session.id },
    file: session.file,
    state,
    terminalState,
    terminalResult,
    timeline_url: session.timelineUrl ?? null,
    sim_ms: simMsOf(session),
    paused: state === 'paused',
    recordedCan: extractRecordedCan(session),
  };
}

function isRealPausedStopPoint(session: SessionView | null): boolean {
  if (!session || !isRunActive(session) || session.result !== null) return false;
  const ls = session.launcherState;
  return ls?.paused === true && ls.holding === true && ls.paused_at_ns === 0n;
}

function validateTargetArg(target: unknown): RunTarget {
  if (!isPlainObject(target)) {
    throw new ActionError(
      'invalid-argument',
      'attach(target) requires a { instance, run_id } object',
      'refused',
    );
  }
  const instance = target['instance'];
  const runId = target['run_id'];
  if (
    typeof instance !== 'string' ||
    instance.length === 0 ||
    typeof runId !== 'string' ||
    runId.length === 0
  ) {
    throw new ActionError(
      'invalid-argument',
      'attach(target) requires non-empty string instance and run_id',
      'refused',
    );
  }
  return { instance, run_id: runId };
}

function cloneAndValidateExpectXl(raw: unknown): Record<string, XlExpectation> {
  if (!isPlainObject(raw)) {
    throw new ActionError(
      'invalid-argument',
      'options.expect_xl must be a non-empty object mapping network names to [hw_type, hw_index, serial, hw_channel]',
      'refused',
    );
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw new ActionError('invalid-argument', 'options.expect_xl must not be empty', 'refused');
  }
  return Object.fromEntries(
    entries.map(([network, tuple]) => {
      if (network.length === 0) {
        throw new ActionError(
          'invalid-argument',
          'options.expect_xl network names must be non-empty strings',
          'refused',
        );
      }
      const validated = validateXlExpectation(tuple);
      if (validated === null) {
        throw new ActionError(
          'invalid-argument',
          `options.expect_xl['${network}'] must be a 4-tuple of uint32 integers`,
          'refused',
        );
      }
      return [network, validated] as const;
    }),
  );
}

function validateRunStartOptions(raw: unknown): RunStartOptions {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new ActionError(
      'invalid-argument',
      'the options of run.start must be an object',
      'refused',
    );
  }
  const unknown = Object.keys(raw).filter((k) => !RUN_START_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of run.start have ${unknown.join(', ')}, which run.start does not know: the fields are ${[...RUN_START_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  if (raw['file'] !== undefined && (typeof raw['file'] !== 'string' || raw['file'].length === 0)) {
    throw new ActionError('invalid-argument', 'options.file must be a non-empty string', 'refused');
  }
  const expectXl =
    raw['expect_xl'] !== undefined ? cloneAndValidateExpectXl(raw['expect_xl']) : undefined;
  if (
    raw['waitUntil'] !== undefined &&
    raw['waitUntil'] !== 'accepted' &&
    raw['waitUntil'] !== 'ready'
  ) {
    throw new ActionError(
      'invalid-argument',
      "options.waitUntil must be 'accepted' or 'ready'",
      'refused',
    );
  }
  if (raw['signal'] !== undefined && !isAbortSignalLike(raw['signal'])) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  if (
    raw['timeoutMs'] !== undefined &&
    (typeof raw['timeoutMs'] !== 'number' ||
      !Number.isFinite(raw['timeoutMs']) ||
      raw['timeoutMs'] <= 0)
  ) {
    throw new ActionError(
      'invalid-argument',
      'options.timeoutMs must be a finite number of milliseconds greater than 0',
      'refused',
    );
  }
  return expectXl !== undefined
    ? { ...(raw as RunStartOptions), expect_xl: expectXl }
    : (raw as RunStartOptions);
}

function validateRunReadyOptions(raw: unknown): RunReadyOptions | ActionError {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    return new ActionError(
      'invalid-argument',
      'the options of run.ready must be an object',
      'refused',
    );
  }
  const unknown = Object.keys(raw).filter((k) => !RUN_READY_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    return new ActionError(
      'unknown-field',
      `the options of run.ready have ${unknown.join(', ')}, which run.ready does not know: the fields are ${[...RUN_READY_OPTION_FIELDS].join(', ')}`,
      'refused',
    );
  }
  const waitForVariables = raw['waitForVariables'];
  if (waitForVariables !== undefined && typeof waitForVariables !== 'boolean') {
    return new ActionError(
      'invalid-argument',
      'options.waitForVariables must be a boolean',
      'refused',
    );
  }
  const rest: Record<string, unknown> = {};
  for (const k of Object.keys(raw)) {
    if (k !== 'waitForVariables') rest[k] = raw[k];
  }
  const untilChecked = validateUntilOptions<FrontStatus>(rest, 'run.ready');
  if (untilChecked instanceof ActionError) return untilChecked;
  return raw as RunReadyOptions;
}

function rejectTargetOnRunWriteOptions(raw: unknown, opName: string): ActionError | null {
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) {
    return new ActionError(
      'invalid-argument',
      `the options of ${opName} must be an object`,
      'refused',
    );
  }
  if ('target' in raw || 'instance' in raw || 'run_id' in raw) {
    return new ActionError(
      'invalid-argument',
      `${opName} is already pinned to its RunHandle target: do not pass target/instance/run_id`,
      'refused',
    );
  }
  return null;
}

function validateTimelineSignalOptions(raw: unknown): { signal?: AbortSignalLike } {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new ActionError(
      'invalid-argument',
      'the options of run.timeline must be an object',
      'refused',
    );
  }
  const unknown = Object.keys(raw).filter((k) => !TIMELINE_SIGNAL_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new ActionError(
      'unknown-field',
      `the options of run.timeline have ${unknown.join(', ')}, which run.timeline does not know: the fields are signal`,
      'refused',
    );
  }
  if (raw['signal'] !== undefined && !isAbortSignalLike(raw['signal'])) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  return raw['signal'] !== undefined ? { signal: raw['signal'] as AbortSignalLike } : {};
}

function makeReplacedVariableView(
  lastView: VariableView | null,
  reasonCode: string,
  reasonMessage: string,
): VariableView {
  return {
    info: lastView?.info ?? null,
    value: lastView?.value ?? null,
    current_value: null,
    display_value: lastView?.value ?? null,
    pending_value: null,
    text: lastView?.text ?? '',
    unit: lastView?.unit ?? '',
    min: lastView?.min ?? null,
    max: lastView?.max ?? null,
    step: lastView?.step ?? null,
    sample_ms: lastView?.sample_ms ?? null,
    sample_ns: lastView?.sample_ns ?? null,
    sample_seq: lastView?.sample_seq ?? null,
    peer_connected: lastView?.peer_connected ?? null,
    stale: false,
    note: reasonMessage,
    availability: lastView?.availability ?? 'unknown',
    can_write: false,
    why: { code: reasonCode, message: reasonMessage },
    writing: false,
    problem: lastView?.problem ?? null,
    condition:
      lastView?.condition.kind === 'ended'
        ? lastView.condition
        : { kind: 'unavailable', status: 'ended' },
    block: 'ended',
    write_phase:
      lastView?.write_phase === 'sending' || lastView?.write_phase === 'queued'
        ? 'unknown'
        : (lastView?.write_phase ?? 'idle'),
    write_status:
      lastView?.write_status.kind === 'sending' || lastView?.write_status.kind === 'queued'
        ? IDLE_WRITE_STATUS
        : (lastView?.write_status ?? IDLE_WRITE_STATUS),
  };
}

export interface RunHandleRegistryDeps {
  readonly low: GuiClient;
  readonly http: HttpTransport;
  readonly sessionFeed: SessionFeed;
  readonly lifecycleGate: RunLifecycleGate;
  readonly actions: FrontActions;
  readonly status: Readable<FrontStatus>;
  readonly clock: Readable<FrontClock>;
  readonly timelineUrl: Readable<string | null>;
  readonly snapshot: () => Snapshot;
  readonly connectionEpoch: Readable<number>;
  readonly answerTimeoutMs: number;
  readonly onError: ErrorSink;
  readonly isClosed: () => boolean;
  readonly makeCloseHook: (message: string, outcome: 'refused' | 'unknown') => CloseWaitHook;
  readonly refuseWriteForLink: () => ActionError | null;
  readonly getFront: () => Front;
}

class RunHandleImpl implements RunHandle {
  readonly instance: string;
  readonly run_id: string;
  readonly readOnlyUnknown: boolean;

  private readonly pinnedTarget: RunTarget;
  private frozenFile: string | null;
  private frozenTimelineUrl: string | null;
  private frozenSimMs: number | null;
  private frozenProblem: Reason | null = null;
  private terminalState: 'ended' | 'crashed' | null;
  private terminalResult: FrontResult | null;
  private replacedFlag: boolean;
  private stagedOp: FrontQueuedOperation | null;
  private recordedCan: boolean | null = null;

  private statusSubCount = 0;
  private statusUpstreamUnsubs: (() => void)[] = [];
  private statusPeeked: RunHandleStatus | null = null;
  private readonly statusCell: Writable<RunHandleStatus | null>;

  readonly status: Readable<RunHandleStatus>;
  readonly time: RunHandle['time'];

  constructor(
    private readonly registry: RunHandleRegistry,
    init: {
      readonly target: RunTarget;
      readonly file: string | null;
      readonly readOnlyUnknown: boolean;
      readonly replaced: boolean;
      readonly terminalState: 'ended' | 'crashed' | null;
      readonly terminalResult: FrontResult | null;
      readonly timelineUrl: string | null;
      readonly simMs: number | null;
      readonly stagedOperation: FrontQueuedOperation | null;
      readonly recordedCan?: boolean | null;
    },
  ) {
    this.pinnedTarget = copyTarget(init.target);
    this.instance = this.pinnedTarget.instance;
    this.run_id = this.pinnedTarget.run_id;
    this.readOnlyUnknown = init.readOnlyUnknown;
    this.frozenFile = init.file;
    this.frozenTimelineUrl = init.timelineUrl;
    this.frozenSimMs = init.simMs;
    this.terminalState = init.terminalState;
    this.terminalResult = init.terminalResult;
    this.replacedFlag = init.replaced;
    this.stagedOp = init.stagedOperation;
    this.recordedCan = init.recordedCan ?? null;
    this.captureRecordedCanFromSession();
    this.statusCell = new Writable<RunHandleStatus | null>(null, sameData, registry.deps.onError);

    const getStatus = (): RunHandleStatus => {
      const next = this.computeStatus();
      if (this.statusSubCount > 0) {
        const cur = this.statusCell.get();
        if (cur !== null && sameData(cur, next)) return cur;
      }
      if (!this.statusPeeked || !sameData(this.statusPeeked, next)) {
        this.statusPeeked = next;
      }
      return this.statusPeeked;
    };

    const refreshStatus = (): void => {
      if (this.statusSubCount === 0) return;
      const next = this.computeStatus();
      this.statusPeeked = next;
      this.statusCell.set(next);
    };

    this.status = {
      get: getStatus,
      subscribe: (listener: (value: RunHandleStatus) => void, options?: SubscribeOptions) =>
        this.registry.deps.isClosed()
          ? () => undefined
          : subscribeReadable(
              {
                get: getStatus,
                subscribeRaw: (fn) => {
                  if (this.statusSubCount === 0) {
                    this.statusSubCount = 1;
                    try {
                      this.statusUpstreamUnsubs = [
                        this.registry.deps.status.subscribe(refreshStatus),
                        this.registry.deps.clock.subscribe(refreshStatus),
                        this.registry.deps.timelineUrl.subscribe(refreshStatus),
                        this.registry.revision.subscribe(refreshStatus),
                      ];
                      const initial = this.computeStatus();
                      this.statusPeeked = initial;
                      this.statusCell.set(initial);
                    } catch (err) {
                      this.teardownStatusUpstream();
                      throw err;
                    }
                  } else {
                    this.statusSubCount += 1;
                  }
                  let done = false;
                  const off = this.statusCell.subscribe((val) => {
                    if (done || val === null) return;
                    fn(val);
                  });
                  return () => {
                    if (done) return;
                    done = true;
                    off();
                    this.statusSubCount -= 1;
                    if (this.statusSubCount === 0) {
                      this.teardownStatusUpstream();
                    }
                  };
                },
              },
              listener,
              options,
            ),
    };

    this.time = {
      pause: (options?: RunActionOptions) => {
        const prepared = this.prepareTimeActionOptions(options);
        if (prepared instanceof ActionError) return Promise.reject(prepared);
        return this.registry.deps.actions.pause(prepared);
      },
      resume: (options?: RunActionOptions) => {
        const prepared = this.prepareTimeActionOptions(options);
        if (prepared instanceof ActionError) return Promise.reject(prepared);
        return this.registry.deps.actions.resume(prepared);
      },
      step: (ms: number, options?: RunActionOptions) => {
        const prepared = this.prepareTimeActionOptions(options);
        if (prepared instanceof ActionError) return Promise.reject(prepared);
        return this.registry.deps.actions.step(ms, prepared);
      },
      runUntil: (atMs: number, options?: RunActionOptions) => {
        const prepared = this.prepareTimeActionOptions(options);
        if (prepared instanceof ActionError) return Promise.reject(prepared);
        return this.registry.deps.actions.runUntil(atMs, prepared);
      },
      setSpeed: (value: number | 'max', options?: RunActionOptions) => {
        const prepared = this.prepareTimeActionOptions(options);
        if (prepared instanceof ActionError) return Promise.reject(prepared);
        return this.registry.deps.actions.setSpeed(value, prepared);
      },
    };
  }

  private prepareTimeActionOptions(options?: RunActionOptions): TimeActionOptions | ActionError {
    const checked = validateRunActionOptions(options);
    if (checked instanceof ActionError) return checked;
    const guardErr = this.guardActiveMutation();
    if (guardErr) return guardErr;
    return {
      ...(checked.signal !== undefined ? { signal: checked.signal } : {}),
      ...(checked.timeoutMs !== undefined ? { timeoutMs: checked.timeoutMs } : {}),
      target: this.target,
    };
  }

  private teardownStatusUpstream(): void {
    this.statusSubCount = 0;
    const unsubs = this.statusUpstreamUnsubs.splice(0, this.statusUpstreamUnsubs.length);
    for (const off of unsubs) off();
    this.statusCell.set(null);
  }

  get target(): RunTarget {
    return copyTarget(this.pinnedTarget);
  }

  get file(): string | null {
    if (this.frozenFile !== null) return this.frozenFile;
    if (this.isCurrentSession()) {
      return this.registry.deps.low.session.session.get()?.file ?? null;
    }
    if (this.readOnlyUnknown) {
      const tl = this.registry.deps.low.session.timelines
        .get()
        .find((item) => item.run_id === this.run_id);
      return tl?.file ?? null;
    }
    return null;
  }

  get active(): boolean {
    if (this.readOnlyUnknown || this.replacedFlag || this.terminalState !== null) return false;
    if (!this.isCurrentSession()) return false;
    const s = this.registry.deps.status.get();
    const session = this.registry.deps.low.session.session.get();
    return (
      isActiveRunState(s.run) &&
      sameRunTarget(s.target, this.pinnedTarget) &&
      session !== null &&
      session.id === this.run_id &&
      isRunActive(session) &&
      session.result === null
    );
  }

  get timeline_url(): string | null {
    if (this.frozenTimelineUrl !== null) return this.frozenTimelineUrl;
    if (this.isCurrentSession()) {
      return this.registry.deps.timelineUrl.get();
    }
    if (this.readOnlyUnknown) {
      const tl = this.registry.deps.low.session.timelines
        .get()
        .find((item) => item.run_id === this.run_id);
      return tl?.timeline_url ?? null;
    }
    return null;
  }

  get staged_operation(): FrontQueuedOperation | null {
    return this.stagedOp;
  }

  isReplaced(): boolean {
    return this.replacedFlag;
  }

  knownTerminalResult(): FrontResult | null {
    return this.terminalResult;
  }

  knownTerminalState(): 'ended' | 'crashed' | null {
    return this.terminalState;
  }

  setStagedOperation(op: FrontQueuedOperation | null): void {
    this.stagedOp = op;
  }

  /** Internal: updates handle record from a SessionFeed snapshot of this exact target. */
  absorbSnapshot(snap: ObservedRunSnapshot): void {
    if (this.readOnlyUnknown || this.replacedFlag) return;
    if (snap.file !== null) this.frozenFile = snap.file;
    if (snap.timeline_url !== null) this.frozenTimelineUrl = snap.timeline_url;
    if (snap.sim_ms !== null) this.frozenSimMs = snap.sim_ms;
    if (snap.recordedCan !== null) this.recordedCan = snap.recordedCan;
    if (snap.terminalState !== null) {
      this.terminalState = snap.terminalState;
      if (snap.terminalResult !== null) {
        this.terminalResult = snap.terminalResult;
      }
    }
  }

  /** Internal: irreversibly transitions this handle to `'replaced'` once another target is committed. */
  markReplaced(): void {
    if (this.readOnlyUnknown || this.replacedFlag) return;
    this.replacedFlag = true;
  }

  private isCurrentSession(): boolean {
    if (this.readOnlyUnknown || this.replacedFlag) return false;
    return sameRunTarget(this.registry.deps.low.session.currentTarget(), this.pinnedTarget);
  }

  private captureRecordedCanFromSession(): void {
    const session = this.registry.deps.low.session.session.get();
    if (!session || session.id !== this.run_id) return;
    const rc = extractRecordedCan(session);
    if (rc !== null) this.recordedCan = rc;
  }

  private makeOpsContext(): RunOpsContext {
    return {
      target: this.target,
      low: this.registry.deps.low,
      http: this.registry.deps.http,
      actions: this.registry.deps.actions,
      snapshot: this.registry.deps.snapshot,
      isClosed: this.registry.deps.isClosed,
      makeCloseHook: this.registry.deps.makeCloseHook,
      isReplaced: () => this.replacedFlag,
      isReadOnlyUnknown: () => this.readOnlyUnknown,
      isCurrentSession: () => this.isCurrentSession(),
      guardActiveMutation: () => this.guardActiveMutation(),
      getStagedOperationSeqForInitialStep: () =>
        this.readOnlyUnknown || this.replacedFlag
          ? null
          : this.registry.getStagedOperationSeqForInitialStep(this.pinnedTarget),
      markStagedOperationConsumed: (seq: number) => {
        if (this.readOnlyUnknown) return;
        this.registry.markStagedOperationConsumed(this.pinnedTarget, seq);
      },
      getRecordedCan: () => {
        this.captureRecordedCanFromSession();
        return this.recordedCan;
      },
    };
  }

  private computeStatus(): RunHandleStatus {
    const frontStatus = this.registry.deps.status.get();
    if (this.readOnlyUnknown) {
      const retained = this.registry.deps.low.session.timelines
        .get()
        .find((item) => item.run_id === this.run_id);
      const currentTarget = this.registry.deps.low.session.currentTarget();
      const state: RunHandleState =
        currentTarget !== null ? 'replaced' : retained ? 'ended' : 'none';
      return {
        link: frontStatus.link,
        state,
        active: false,
        sim_ms: retained?.ended_sim_ms ?? null,
        paused: false,
        result: null,
        timeline_url: retained?.timeline_url ?? null,
        problem: linkProblem(this.registry.deps.snapshot()),
      };
    }
    if (this.replacedFlag) {
      return {
        link: frontStatus.link,
        state: 'replaced',
        active: false,
        sim_ms: this.frozenSimMs,
        paused: false,
        result: this.terminalResult,
        timeline_url: this.frozenTimelineUrl,
        problem: linkProblem(this.registry.deps.snapshot()) ?? this.frozenProblem,
      };
    }
    if (this.isCurrentSession()) {
      const session = this.registry.deps.low.session.session.get();
      const frontMatchesThis = sameRunTarget(frontStatus.target, this.pinnedTarget);
      const isSessionLive =
        session !== null &&
        session.id === this.run_id &&
        isRunActive(session) &&
        session.result === null;
      const sessionSnap =
        !frontMatchesThis && session !== null && session.id === this.run_id
          ? extractSessionSnapshot(this.instance, session)
          : null;
      let runState: RunState;
      if (this.terminalState !== null) {
        runState = this.terminalState;
      } else if (frontMatchesThis) {
        runState = frontStatus.run;
      } else if (sessionSnap !== null) {
        runState = sessionSnap.state;
      } else {
        runState = 'ended';
      }
      if (isActiveRunState(runState) && (!frontMatchesThis || !isSessionLive)) {
        const fallback =
          sessionSnap ??
          (session !== null && session.id === this.run_id
            ? extractSessionSnapshot(this.instance, session)
            : null);
        runState =
          fallback?.terminalState ??
          (fallback && !isActiveRunState(fallback.state) ? fallback.state : 'ended');
      }
      const clock = frontMatchesThis ? this.registry.deps.clock.get() : null;
      const simMs = clock?.sim_ms ?? (session ? simMsOf(session) : null) ?? this.frozenSimMs;
      if (simMs !== null) this.frozenSimMs = simMs;
      const tlUrl =
        (frontMatchesThis
          ? this.registry.deps.timelineUrl.get()
          : (session?.timelineUrl ?? null)) ?? this.frozenTimelineUrl;
      if (tlUrl !== null) this.frozenTimelineUrl = tlUrl;
      const res =
        this.terminalResult ??
        (frontMatchesThis ? frontStatus.result : (sessionSnap?.terminalResult ?? null));
      if (res !== null && (runState === 'ended' || runState === 'crashed')) {
        this.terminalState = runState;
        this.terminalResult = res;
      }
      if (
        frontMatchesThis &&
        frontStatus.problem !== null &&
        linkProblem(this.registry.deps.snapshot()) === null
      ) {
        this.frozenProblem = frontStatus.problem;
      }
      return {
        link: frontStatus.link,
        state: runState,
        active: isActiveRunState(runState) && frontMatchesThis && isSessionLive,
        sim_ms: simMs,
        paused: runState === 'paused',
        result: res,
        timeline_url: tlUrl,
        problem: frontMatchesThis
          ? frontStatus.problem
          : (linkProblem(this.registry.deps.snapshot()) ?? this.frozenProblem),
      };
    }
    // Not current session yet / disconnected before switch -> terminal or replaced.
    if (this.terminalState !== null) {
      return {
        link: frontStatus.link,
        state: this.terminalState,
        active: false,
        sim_ms: this.frozenSimMs,
        paused: false,
        result: this.terminalResult,
        timeline_url: this.frozenTimelineUrl,
        problem: linkProblem(this.registry.deps.snapshot()) ?? this.frozenProblem,
      };
    }
    return {
      link: frontStatus.link,
      state: 'replaced',
      active: false,
      sim_ms: this.frozenSimMs,
      paused: false,
      result: this.terminalResult,
      timeline_url: this.frozenTimelineUrl,
      problem: linkProblem(this.registry.deps.snapshot()) ?? this.frozenProblem,
    };
  }

  private guardActiveMutation(): ActionError | null {
    if (this.registry.deps.isClosed()) {
      return new ActionError(
        'closed',
        'the client was closed before the operation was sent',
        'refused',
      );
    }
    if (this.readOnlyUnknown || this.replacedFlag) {
      return new ActionError(
        'session-changed',
        'this run handle is no longer the active run',
        'refused',
      );
    }
    if (!this.isCurrentSession()) {
      return new ActionError(
        'session-changed',
        'this run handle is no longer the active run',
        'refused',
      );
    }
    if (!this.active) {
      return new ActionError('not-running', 'this run is no longer active', 'refused');
    }
    return null;
  }

  private guardStoppableMutation(force: boolean): ActionError | null {
    if (this.registry.deps.isClosed()) {
      return new ActionError('closed', 'the client was closed before stop was sent', 'refused');
    }
    if (this.readOnlyUnknown || this.replacedFlag) {
      return new ActionError(
        'session-changed',
        'this run handle is no longer the active run',
        'refused',
      );
    }
    if (this.terminalState !== null) {
      return new ActionError('not-running', 'this run has already ended', 'refused');
    }
    if (!this.isCurrentSession()) {
      return new ActionError(
        'session-changed',
        'this run handle is no longer the active run',
        'refused',
      );
    }
    const state = this.computeStatus().state;
    if (state === 'ended' || state === 'crashed' || state === 'none' || state === 'replaced') {
      return new ActionError('not-running', 'this run has already ended', 'refused');
    }
    if (!force && state === 'stopping') {
      return new ActionError(
        'already-stopping',
        'a stop has been asked for: wait, or force the stop',
        'refused',
      );
    }
    return null;
  }

  stop(options?: RunActionOptions): Promise<void> {
    const checked = validateRunActionOptions(options);
    if (checked instanceof ActionError) return Promise.reject(checked);
    const guardErr = this.guardStoppableMutation(false);
    if (guardErr) return Promise.reject(guardErr);
    return this.registry.deps.actions.stop({
      ...(checked.signal !== undefined ? { signal: checked.signal } : {}),
      ...(checked.timeoutMs !== undefined ? { timeoutMs: checked.timeoutMs } : {}),
      target: this.target,
    });
  }

  forceStop(options?: RunActionOptions): Promise<void> {
    const checked = validateRunActionOptions(options);
    if (checked instanceof ActionError) return Promise.reject(checked);
    const guardErr = this.guardStoppableMutation(true);
    if (guardErr) return Promise.reject(guardErr);
    return this.registry.deps.actions.forceStop({
      ...(checked.signal !== undefined ? { signal: checked.signal } : {}),
      ...(checked.timeoutMs !== undefined ? { timeoutMs: checked.timeoutMs } : {}),
      target: this.target,
    });
  }

  startPeer(peer: string, options?: PeerStartOptions): Promise<PeerStartResult> {
    return runStartPeer(this.makeOpsContext(), peer, options);
  }

  stopPeer(peer: string, options?: PeerStopOptions): Promise<PeerStopResult> {
    return runStopPeer(this.makeOpsContext(), peer, options);
  }

  ready(rawOptions?: RunReadyOptions): Promise<FrontStatus> {
    const validated = validateRunReadyOptions(rawOptions);
    if (validated instanceof ActionError) return Promise.reject(validated);
    const waitForVariables = validated.waitForVariables !== false;
    const signal = validated.signal;
    const timeoutMs = validated.timeoutMs;
    const callerFailIf = validated.failIf;
    if (this.registry.deps.isClosed()) {
      return Promise.reject(
        new ActionError(
          'closed',
          'the client was closed while waiting for the run to be ready',
          'refused',
        ),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new ActionError('aborted', 'the wait for run.ready was aborted', 'unknown'),
      );
    }
    if (this.readOnlyUnknown) {
      const hasCurrent = this.registry.deps.low.session.currentTarget() !== null;
      return Promise.reject(
        new ActionError(
          hasCurrent ? 'session-changed' : 'not-running',
          'cannot wait for ready on an unknown attached run target',
          'refused',
        ),
      );
    }

    return new Promise<FrontStatus>((resolve, reject) => {
      let settled = false;
      let deferredOfflineQueued = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unregisterClose: (() => void) | undefined;
      const cleanups: (() => void)[] = [];
      const closeHook = this.registry.deps.makeCloseHook(
        'the client was closed while waiting for the run to be ready',
        'refused',
      );

      const finish = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        timer = undefined;
        unregisterClose?.();
        unregisterClose = undefined;
        for (const off of cleanups) off();
        cleanups.length = 0;
        if (signal) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // Ignore removeEventListener errors during cleanup.
          }
        }
        done();
      };

      const onAbort = () =>
        finish(() =>
          reject(new ActionError('aborted', 'the wait for run.ready was aborted', 'unknown')),
        );

      const evaluate = (confirmOffline: boolean) => {
        if (settled) return;
        const s = this.registry.deps.status.get();
        if (s.link === 'rejected' || s.link === 'incompatible') {
          finish(() => reject(new ActionError(s.link, s.problem?.message ?? s.link, 'refused')));
          return;
        }
        if (this.terminalState === 'crashed') {
          finish(() =>
            reject(
              new ActionError(
                'launcher-crashed',
                this.terminalResult?.message ?? 'launcher crashed',
                'refused',
              ),
            ),
          );
          return;
        }
        if (this.terminalState === 'ended') {
          finish(() =>
            reject(
              new ActionError(
                this.terminalResult?.ok ? 'ended' : 'run-failed',
                this.terminalResult?.message ?? 'the run has ended',
                'refused',
              ),
            ),
          );
          return;
        }
        if (this.replacedFlag) {
          finish(() =>
            reject(
              new ActionError(
                'session-changed',
                'another run replaced this run before it became ready',
                'refused',
              ),
            ),
          );
          return;
        }
        if (s.link === 'offline') {
          // Within an explicit caller timeoutMs, tolerate transient WS disconnects for same-T resync;
          // without timeoutMs, fail on offline (deferred by a microtask so rejected/incompatible win).
          if (timeoutMs === undefined) {
            if (confirmOffline) {
              finish(() =>
                reject(new ActionError('offline', s.problem?.message ?? 'offline', 'refused')),
              );
            } else if (!deferredOfflineQueued) {
              deferredOfflineQueued = true;
              queueMicrotask(() => {
                deferredOfflineQueued = false;
                if (!settled) evaluate(true);
              });
            }
          }
          return;
        }
        if (s.link === 'online' && sameRunTarget(s.target, this.pinnedTarget)) {
          if (s.run === 'crashed') {
            finish(() =>
              reject(
                new ActionError(
                  'launcher-crashed',
                  s.result?.message ?? s.problem?.message ?? 'launcher crashed',
                  'refused',
                ),
              ),
            );
            return;
          }
          if (s.run === 'ended') {
            finish(() =>
              reject(
                new ActionError(
                  s.result?.ok ? 'ended' : 'run-failed',
                  s.result?.message ?? 'the run has ended',
                  'refused',
                ),
              ),
            );
            return;
          }
          if (s.run === 'stopping') {
            finish(() => reject(new ActionError('stopping', 'the run is stopping', 'refused')));
            return;
          }
          if (s.run === 'running' || s.run === 'paused') {
            if (!waitForVariables) {
              finish(() => resolve(s));
              return;
            }
            const vars = this.registry.deps.low.variables.state.get();
            if (vars.run_id === this.run_id) {
              if (vars.status === 'ready') {
                finish(() => resolve(s));
                return;
              }
              if (vars.status === 'failed') {
                finish(() =>
                  reject(
                    new ActionError(
                      'not-ready',
                      vars.reason ?? 'variables failed to initialize',
                      'refused',
                    ),
                  ),
                );
                return;
              }
            }
          }
          if (callerFailIf) {
            try {
              const failed = toFailIfError(callerFailIf(s));
              if (failed) {
                finish(() => reject(failed));
                return;
              }
            } catch (err) {
              finish(() => reject(err));
              return;
            }
          }
        } else if (s.link === 'online' && !sameRunTarget(s.target, this.pinnedTarget)) {
          finish(() =>
            reject(
              new ActionError(
                s.target !== null ? 'session-changed' : 'not-running',
                'this run is no longer active on the server',
                'refused',
              ),
            ),
          );
          return;
        }
      };

      const check = () => evaluate(false);
      cleanups.push(
        this.registry.deps.status.subscribe(check),
        this.registry.deps.low.variables.state.subscribe(check),
        this.registry.revision.subscribe(check),
      );
      unregisterClose = closeHook.register(() => finish(() => reject(closeHook.error())));
      signal?.addEventListener('abort', onAbort, { once: true });
      check();
      if (!settled && timeoutMs !== undefined) {
        timer = setTimeout(
          () =>
            finish(() =>
              reject(
                new ActionError(
                  'timeout',
                  `run '${this.run_id}' did not become ready within ${timeoutMs / 1000} s`,
                  'unknown',
                ),
              ),
            ),
          Math.min(timeoutMs, TIMER_MAX_MS),
        );
        (timer as { unref?: () => void }).unref?.();
      }
    });
  }

  done(rawOptions?: UntilOptions<FrontStatus>): Promise<FrontResult> {
    const validated = validateUntilOptions<FrontStatus>(rawOptions, 'run.done');
    if (validated instanceof ActionError) return Promise.reject(validated);
    const signal = validated.signal;
    const timeoutMs = validated.timeoutMs;
    const callerFailIf = validated.failIf;
    if (signal?.aborted) {
      return Promise.reject(
        new ActionError('aborted', 'the wait for run.done was aborted', 'unknown'),
      );
    }
    // Preserve known terminal result even after replacement (or after close once already finished).
    if (this.terminalResult !== null) {
      return Promise.resolve(this.terminalResult);
    }
    if (this.registry.deps.isClosed()) {
      return Promise.reject(
        new ActionError(
          'closed',
          'the client was closed while waiting for the run to finish',
          'unknown',
        ),
      );
    }
    if (this.readOnlyUnknown) {
      const hasCurrent = this.registry.deps.low.session.currentTarget() !== null;
      return Promise.reject(
        new ActionError(
          hasCurrent ? 'session-changed' : 'not-running',
          'cannot wait for done on an unknown attached run target',
          'refused',
        ),
      );
    }
    if (this.replacedFlag) {
      return Promise.reject(
        new ActionError(
          'session-changed',
          'another run replaced this run before its result was observed',
          'unknown',
        ),
      );
    }

    return new Promise<FrontResult>((resolve, reject) => {
      let settled = false;
      let deferredOfflineQueued = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unregisterClose: (() => void) | undefined;
      const cleanups: (() => void)[] = [];
      const closeHook = this.registry.deps.makeCloseHook(
        'the client was closed while waiting for the run to finish',
        'unknown',
      );

      const finish = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        timer = undefined;
        unregisterClose?.();
        unregisterClose = undefined;
        for (const off of cleanups) off();
        cleanups.length = 0;
        if (signal) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // Ignore removeEventListener errors during cleanup.
          }
        }
        done();
      };

      const onAbort = () =>
        finish(() =>
          reject(new ActionError('aborted', 'the wait for run.done was aborted', 'unknown')),
        );

      const evaluate = (confirmOffline: boolean) => {
        if (settled) return;
        if (this.terminalResult !== null) {
          finish(() => resolve(this.terminalResult!));
          return;
        }
        const s = this.registry.deps.status.get();
        if (s.link === 'rejected' || s.link === 'incompatible') {
          finish(() => reject(new ActionError(s.link, s.problem?.message ?? s.link, 'refused')));
          return;
        }
        if (this.replacedFlag) {
          finish(() =>
            reject(
              new ActionError(
                'session-changed',
                'another run replaced this run before its result was observed',
                'unknown',
              ),
            ),
          );
          return;
        }
        if (s.link === 'offline') {
          if (timeoutMs === undefined) {
            if (confirmOffline) {
              finish(() =>
                reject(new ActionError('offline', s.problem?.message ?? 'offline', 'refused')),
              );
            } else if (!deferredOfflineQueued) {
              deferredOfflineQueued = true;
              queueMicrotask(() => {
                deferredOfflineQueued = false;
                if (!settled) evaluate(true);
              });
            }
          }
          return;
        }
        if (s.link === 'online' && sameRunTarget(s.target, this.pinnedTarget)) {
          if ((s.run === 'ended' || s.run === 'crashed') && s.result !== null) {
            this.terminalState = s.run;
            this.terminalResult = s.result;
            finish(() => resolve(s.result!));
            return;
          }
          if (callerFailIf) {
            try {
              const failed = toFailIfError(callerFailIf(s));
              if (failed) {
                finish(() => reject(failed));
                return;
              }
            } catch (err) {
              finish(() => reject(err));
              return;
            }
          }
        } else if (s.link === 'online' && !sameRunTarget(s.target, this.pinnedTarget)) {
          finish(() =>
            reject(
              new ActionError(
                s.target !== null ? 'session-changed' : 'not-running',
                'this run is no longer present on the server',
                'unknown',
              ),
            ),
          );
          return;
        }
      };

      const check = () => evaluate(false);
      cleanups.push(
        this.registry.deps.status.subscribe(check),
        this.registry.revision.subscribe(check),
      );
      unregisterClose = closeHook.register(() => finish(() => reject(closeHook.error())));
      signal?.addEventListener('abort', onAbort, { once: true });
      check();
      if (!settled && timeoutMs !== undefined) {
        timer = setTimeout(
          () =>
            finish(() =>
              reject(
                new ActionError(
                  'timeout',
                  `run '${this.run_id}' did not finish within ${timeoutMs / 1000} s`,
                  'unknown',
                ),
              ),
            ),
          Math.min(timeoutMs, TIMER_MAX_MS),
        );
        (timer as { unref?: () => void }).unref?.();
      }
    });
  }

  variable(ref: string | VariableRef): RunVariable {
    const named = refOf(ref);
    const target = this.target;
    const front = this.registry.deps.getFront();
    const baseVar = (): FrontVariable => front.variable(named);
    const isReadingAllowed = (): boolean =>
      !this.readOnlyUnknown &&
      !this.replacedFlag &&
      sameRunTarget(this.registry.deps.low.session.currentTarget(), this.pinnedTarget);

    let lastPinnedView: VariableView | null = null;
    let lastReturnedView: VariableView | null = null;
    let frozenReplacedView: VariableView | null = null;

    const memoizeView = (next: VariableView): VariableView => {
      if (lastReturnedView !== null && sameData(lastReturnedView, next)) {
        return lastReturnedView;
      }
      lastReturnedView = next;
      return next;
    };

    const readPinnedView = (): VariableView => {
      if (frozenReplacedView !== null) return frozenReplacedView;
      if (!isReadingAllowed()) {
        const view = memoizeView(
          makeReplacedVariableView(
            lastPinnedView,
            this.readOnlyUnknown || this.replacedFlag ? 'session-changed' : 'not-running',
            this.readOnlyUnknown || this.replacedFlag
              ? 'this run has been replaced by another run'
              : 'this run is no longer active',
          ),
        );
        if (this.readOnlyUnknown || this.replacedFlag) {
          frozenReplacedView = view;
        }
        return view;
      }
      const varsState = this.registry.deps.low.variables.state.get();
      if (varsState.run_id !== null && varsState.run_id !== this.run_id) {
        return memoizeView(
          makeReplacedVariableView(
            lastPinnedView,
            'session-changed',
            'this run has been replaced by another run',
          ),
        );
      }
      const raw = baseVar().get();
      const candidate: VariableView = this.active
        ? raw
        : {
            ...raw,
            can_write: false,
            why: raw.why ?? { code: 'not-running', message: 'this run is no longer active' },
          };
      const view = memoizeView(candidate);
      lastPinnedView = view;
      return view;
    };

    const runVar: RunVariable = {
      target,
      get: readPinnedView,
      subscribe: (
        listener: (value: VariableView) => void,
        subOptions?: VariableSubscribeOptions,
      ) => {
        const validated = validateFrontSubscribeOptions(subOptions);
        if (this.registry.deps.isClosed() || validated.signal?.aborted) {
          return () => undefined;
        }
        // If already replaced or unknown-attached, open ZERO upstream subscriptions and never leak another run's values.
        if (this.readOnlyUnknown || this.replacedFlag) {
          if (validated.immediate) {
            listener(readPinnedView());
          }
          return () => undefined;
        }
        let unsubbed = false;
        let baseUnsub: (() => void) | null = null;
        let revUnsub: (() => void) | null = null;
        let statusUnsub: (() => void) | null = null;
        const sig = validated.signal;
        let lastEmitted: VariableView | null = null;

        const teardownUpstream = () => {
          const b = baseUnsub;
          baseUnsub = null;
          b?.();
          const r = revUnsub;
          revUnsub = null;
          r?.();
          const st = statusUnsub;
          statusUnsub = null;
          st?.();
        };

        const cleanup = () => {
          if (unsubbed) return;
          unsubbed = true;
          if (sig) {
            try {
              sig.removeEventListener('abort', onAbort);
            } catch {
              // Ignore removeEventListener errors during cleanup.
            }
          }
          teardownUpstream();
        };
        const onAbort = () => cleanup();

        const emit = (next: VariableView) => {
          if (unsubbed) return;
          if (lastEmitted !== null && sameData(lastEmitted, next)) return;
          lastEmitted = next;
          listener(next);
        };

        const onBaseChange = () => {
          if (unsubbed) return;
          if (!isReadingAllowed()) {
            // Another run took over: detach upstream immediately and emit terminal snapshot without leaking B's values!
            teardownUpstream();
            emit(readPinnedView());
            return;
          }
          emit(readPinnedView());
        };

        const onRegistryChange = () => {
          if (unsubbed) return;
          if (this.replacedFlag || !isReadingAllowed()) {
            teardownUpstream();
            emit(readPinnedView());
          }
        };

        const onStatusChange = () => {
          if (unsubbed) return;
          if (this.replacedFlag || !isReadingAllowed()) {
            teardownUpstream();
            emit(readPinnedView());
            return;
          }
          emit(readPinnedView());
        };

        sig?.addEventListener('abort', onAbort, { once: true });
        try {
          if (!unsubbed) {
            revUnsub = this.registry.revision.subscribe(onRegistryChange);
            statusUnsub = this.registry.deps.status.subscribe(onStatusChange);
          }
          if (!unsubbed && isReadingAllowed()) {
            baseUnsub = baseVar().subscribe(onBaseChange, {
              ...(validated.periodMs !== undefined ? { periodMs: validated.periodMs } : {}),
            });
          }
          if (!unsubbed) {
            if (validated.immediate) {
              emit(readPinnedView());
            } else if (lastEmitted === null) {
              lastEmitted = readPinnedView();
            }
          }
        } catch (err) {
          cleanup();
          throw err;
        }
        return cleanup;
      },
      writeLatest: (value: WriteValue, writeOptions?: RunVariableWriteLatestOptions) => {
        const badTarget = rejectTargetOnRunWriteOptions(writeOptions, 'run.variable.writeLatest');
        if (badTarget) throw badTarget;
        const validated = validateWriteLatestOptions(writeOptions);
        if (this.guardActiveMutation() !== null) return;
        baseVar().writeLatest(
          value,
          preserveWriteInitiator(writeOptions, { ...validated, target }),
        );
      },
      enqueue: (value: WriteValue, writeOptions?: RunWriteOptions): Promise<QueuedWrite> => {
        const badTarget = rejectTargetOnRunWriteOptions(writeOptions, 'run.variable.enqueue');
        if (badTarget) return Promise.reject(badTarget);
        const bad = validateFrontWriteOptions(writeOptions);
        if (bad) return Promise.reject(bad);
        const guardErr = this.guardActiveMutation();
        if (guardErr) return Promise.reject(guardErr);
        return baseVar().enqueue(
          value,
          preserveWriteInitiator(writeOptions, { ...writeOptions, target }),
        );
      },
      write: (value: WriteValue, writeOptions?: RunWriteAppliedOptions): Promise<WriteResult> => {
        const badTarget = rejectTargetOnRunWriteOptions(writeOptions, 'run.variable.write');
        if (badTarget) return Promise.reject(badTarget);
        const bad = validateFrontWriteOptions(writeOptions);
        if (bad) return Promise.reject(bad);
        const guardErr = this.guardActiveMutation();
        if (guardErr) return Promise.reject(guardErr);
        return baseVar().write(
          value,
          preserveWriteInitiator(writeOptions, { ...writeOptions, target }),
        );
      },
      bindRange: (input: RangeInputLike, bindOptions?: BindRangeOptions): (() => void) => {
        const adapter: Pick<FrontVariable, 'get' | 'subscribe' | 'writeLatest'> = {
          get: runVar.get,
          subscribe: runVar.subscribe,
          writeLatest: (val, opts) => {
            if (opts?.target && !sameRunTarget(opts.target, target)) return;
            runVar.writeLatest(
              val,
              preserveWriteInitiator(opts, {
                ...(opts?.atMs !== undefined ? { atMs: opts.atMs } : {}),
                ...(opts?.late !== undefined ? { late: opts.late } : {}),
                ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
              }),
            );
          },
        };
        return bindRangeControl(
          adapter,
          this.registry.deps.low,
          named,
          input,
          bindOptions,
          this.registry.deps.onError,
          () => this.active,
        );
      },
    };
    const batch = clientBatchCoordinator(this.registry.deps.low);
    if (batch) registerObservableBatch(runVar, batch);
    return runVar;
  }

  enqueueVariables(
    writes: FlatVariableWrites,
    options?: RunWriteOptions,
  ): Promise<FrontQueuedOperation> {
    const badTarget = rejectTargetOnRunWriteOptions(options, 'run.enqueueVariables');
    if (badTarget) return Promise.reject(badTarget);
    const bad = validateFrontWriteOptions(options);
    if (bad) return Promise.reject(bad);
    const guardErr = this.guardActiveMutation();
    if (guardErr) return Promise.reject(guardErr);
    return this.registry.deps.getFront().enqueueVariables(writes, {
      ...options,
      target: this.target,
    });
  }

  writeVariables(
    writes: FlatVariableWrites,
    options?: RunWriteAppliedOptions,
  ): Promise<OperationView> {
    const badTarget = rejectTargetOnRunWriteOptions(options, 'run.writeVariables');
    if (badTarget) return Promise.reject(badTarget);
    const bad = validateFrontWriteOptions(options);
    if (bad) return Promise.reject(bad);
    const guardErr = this.guardActiveMutation();
    if (guardErr) return Promise.reject(guardErr);
    return this.registry.deps.getFront().writeVariables(writes, {
      ...options,
      target: this.target,
    });
  }

  readSnapshot<const R extends VariableRefMap>(
    read: R,
    options?: QueryWindowOptions,
  ): Promise<ReadSnapshotResult<R>> {
    return runReadSnapshot(this.makeOpsContext(), read, options);
  }

  stepAndRead<const O extends StepAndReadInput>(
    options: O,
  ): Promise<StepAndReadResult<PropOf<O, 'read'>, PropOf<O, 'writes'>>> {
    return runStepAndRead(this.makeOpsContext(), options);
  }

  queryCanWindow(
    window: CanWindowRange,
    filter: CanJ1939WindowFilter,
    options?: QueryWindowOptions,
  ): Promise<CanWindowResult<'j1939'>>;
  queryCanWindow(
    window: CanWindowRange,
    filter?: CanFramesWindowFilter,
    options?: QueryWindowOptions,
  ): Promise<CanWindowResult<'frames'>>;
  queryCanWindow(
    window: CanWindowRange,
    filter: CanWindowFilter,
    options?: QueryWindowOptions,
  ): Promise<CanWindowResult<'frames'> | CanWindowResult<'j1939'>>;
  queryCanWindow(
    window: CanWindowRange,
    filter?: CanWindowFilter,
    options?: QueryWindowOptions,
  ): Promise<CanWindowResult<'frames'> | CanWindowResult<'j1939'>> {
    return runQueryCanWindow(this.makeOpsContext(), window, filter, options);
  }

  timeline(options?: { readonly signal?: AbortSignalLike | undefined }): Promise<unknown> {
    let validated: { signal?: AbortSignalLike };
    try {
      validated = validateTimelineSignalOptions(options);
    } catch (err) {
      return Promise.reject(actionError(err));
    }
    return this.registry.deps.getFront().timeline({
      runId: this.run_id,
      ...(validated.signal !== undefined ? { signal: validated.signal } : {}),
    });
  }
}

export class RunHandleRegistry {
  private currentRunTarget: RunTarget | null = null;
  private currentActiveHandle: RunHandleImpl | null = null;
  private currentStagedOp: {
    readonly target: RunTarget;
    readonly operation: FrontQueuedOperation;
    consumed: boolean;
  } | null = null;
  private lastObserved: ObservedRunSnapshot | null = null;
  private pendingStart: PendingStartObservation | null = null;
  private readonly awaitingNewRunValue: Writable<boolean>;
  /** WeakRefs ONLY to handles bound to `currentRunTarget` — cleared on every run switch (O(1) bounded memory). */
  private readonly currentRunHandles = new Set<WeakRef<RunHandleImpl>>();
  private readonly revisionValue: Writable<number>;
  private readonly stopTransition: () => void;

  readonly revision: Readable<number>;
  readonly awaitingNewRun: Readable<boolean>;

  constructor(readonly deps: RunHandleRegistryDeps) {
    this.revisionValue = new Writable<number>(0, Object.is, deps.onError);
    this.revision = this.revisionValue.readonly();
    this.awaitingNewRunValue = new Writable<boolean>(false, Object.is, deps.onError);
    this.awaitingNewRun = this.awaitingNewRunValue.readonly();

    // Seed from existing SessionFeed state if already populated.
    const existingSession = deps.low.session.session.get();
    const existingInstance = deps.low.session.currentInstance();
    if (existingSession && existingInstance) {
      this.currentRunTarget = { instance: existingInstance, run_id: existingSession.id };
      this.lastObserved = extractSessionSnapshot(existingInstance, existingSession);
    }

    this.stopTransition = deps.sessionFeed.onRunTransition((transition) =>
      this.stageTransition(transition),
    );
  }

  private setPendingStart(next: PendingStartObservation | null): void {
    this.pendingStart = next;
    this.updateAwaitingNewRun();
  }

  private updateAwaitingNewRun(): void {
    const p = this.pendingStart;
    const awaiting =
      p !== null &&
      p.ack !== null &&
      p.matchedObserved === null &&
      p.firstObserved === null &&
      !p.sawOtherTargetAfterBaseline &&
      !p.sawDifferentInstance;
    this.awaitingNewRunValue.set(awaiting);
  }

  dispose(): void {
    this.stopTransition();
    this.currentActiveHandle = null;
    this.currentStagedOp = null;
    this.currentRunHandles.clear();
    this.setPendingStart(null);
  }

  private stagedOperationFor(target: RunTarget): FrontQueuedOperation | null {
    return this.currentStagedOp !== null && sameRunTarget(this.currentStagedOp.target, target)
      ? this.currentStagedOp.operation
      : null;
  }

  private recordStagedOperation(
    target: RunTarget,
    operation: FrontQueuedOperation,
    handle: RunHandleImpl,
  ): void {
    handle.setStagedOperation(operation);
    if (!sameRunTarget(this.deps.low.session.currentTarget(), target)) {
      return;
    }
    const session = this.deps.low.session.session.get();
    const consumed =
      session !== null && session.id === target.run_id && session.launcherState?.holding === false;
    this.currentStagedOp = { target: copyTarget(target), operation, consumed };
    this.forEachCurrentHandle((h) => {
      if (sameRunTarget(h.target, target)) {
        h.setStagedOperation(operation);
      }
    });
  }

  getStagedOperationSeqForInitialStep(target: RunTarget): number | null {
    const rec = this.currentStagedOp;
    if (rec === null || !sameRunTarget(rec.target, target) || rec.consumed) {
      return null;
    }
    const session = this.deps.low.session.session.get();
    if (
      sameRunTarget(this.deps.low.session.currentTarget(), target) &&
      session !== null &&
      session.id === target.run_id &&
      session.launcherState?.holding === false
    ) {
      rec.consumed = true;
      return null;
    }
    return rec.operation.seq;
  }

  markStagedOperationConsumed(target: RunTarget, seq: number): void {
    if (
      this.currentStagedOp !== null &&
      sameRunTarget(this.currentStagedOp.target, target) &&
      this.currentStagedOp.operation.seq === seq
    ) {
      this.currentStagedOp.consumed = true;
    }
  }

  private bumpRevisionDeferred(): () => void {
    return this.revisionValue.setDeferred(this.revisionValue.get() + 1);
  }

  private registerLiveHandle(handle: RunHandleImpl): void {
    if (handle.readOnlyUnknown || handle.isReplaced()) return;
    // Prune dead WeakRefs opportunistically so repeated attach() during one run stays bounded.
    if (this.currentRunHandles.size >= 16) {
      for (const wr of this.currentRunHandles) {
        if (wr.deref() === undefined) this.currentRunHandles.delete(wr);
      }
    }
    this.currentRunHandles.add(new WeakRef(handle));
  }

  private forEachCurrentHandle(fn: (handle: RunHandleImpl) => void): void {
    for (const wr of [...this.currentRunHandles]) {
      const h = wr.deref();
      if (!h) {
        this.currentRunHandles.delete(wr);
        continue;
      }
      fn(h);
    }
  }

  private recordPendingStartSession(snap: ObservedRunSnapshot, replaced: boolean): void {
    const pending = this.pendingStart;
    if (!pending) return;
    const isBaseline =
      snap.target.instance === pending.baseline.instance &&
      snap.target.run_id === pending.baseline.run_id;
    if (snap.target.instance !== pending.baseline.instance) {
      pending.sawDifferentInstance = true;
    }
    if (!isBaseline) {
      if (pending.firstObserved === null) {
        pending.firstObserved = { ...snap };
      } else if (sameRunTarget(pending.firstObserved.target, snap.target)) {
        pending.firstObserved = { ...snap };
      } else {
        pending.sawOtherTargetAfterBaseline = true;
      }
    }
    if (pending.ack && sameRunTarget(snap.target, pending.ack)) {
      pending.matchedObserved = { ...snap };
    } else if (pending.ack && !isBaseline && !sameRunTarget(snap.target, pending.ack)) {
      pending.sawOtherTargetAfterBaseline = true;
    }
    void replaced;
  }

  private stageTransition(transition: CommittedRunTransition): () => void {
    let pendingNeedsUpdate = false;
    const prevTarget = this.currentRunTarget;
    const nextTarget: RunTarget | null =
      transition.instance !== null && transition.session !== null
        ? { instance: transition.instance, run_id: transition.session.id }
        : null;

    // 1. Apply every superseded session snapshot (e.g. A's result in `[event(result A), session(B)]`)
    //    BEFORE replacing old handles so A's terminal result and timeline_url are never lost.
    for (const sup of transition.superseded) {
      const snap = extractSessionSnapshot(sup.instance, sup.session);
      if (sameRunTarget(prevTarget, snap.target)) {
        this.forEachCurrentHandle((h) => h.absorbSnapshot(snap));
        this.lastObserved = snap;
      }
      if (this.pendingStart) {
        this.recordPendingStartSession(snap, true);
        pendingNeedsUpdate = true;
      }
    }

    // 2. If target switched (or hello(null) / different instance), irreversibly mark old handles replaced
    //    and clear currentRunHandles so O(1) memory is preserved across 1,000+ runs.
    const targetChanged =
      transition.switched || (prevTarget !== null && !sameRunTarget(prevTarget, nextTarget));
    if (targetChanged) {
      this.forEachCurrentHandle((h) => {
        if (!sameRunTarget(h.target, nextTarget)) {
          h.markReplaced();
        }
      });
      this.currentRunHandles.clear();
      this.currentActiveHandle = null;
      this.currentStagedOp = null;
    } else if (
      this.currentStagedOp !== null &&
      !sameRunTarget(this.currentStagedOp.target, nextTarget)
    ) {
      this.currentStagedOp = null;
    }

    // 3. Apply final session of this batch.
    this.currentRunTarget = nextTarget;
    if (transition.instance !== null && transition.session !== null) {
      if (
        this.currentStagedOp !== null &&
        sameRunTarget(this.currentStagedOp.target, nextTarget) &&
        transition.session.launcherState?.holding === false
      ) {
        this.currentStagedOp.consumed = true;
      }
      const finalSnap = extractSessionSnapshot(transition.instance, transition.session);
      this.lastObserved = finalSnap;
      this.forEachCurrentHandle((h) => {
        if (sameRunTarget(h.target, finalSnap.target)) {
          h.absorbSnapshot(finalSnap);
        }
      });
      if (!isActiveRunState(finalSnap.state)) {
        this.currentActiveHandle = null;
      }
      if (this.pendingStart) {
        this.recordPendingStartSession(finalSnap, false);
        pendingNeedsUpdate = true;
      }
    } else if (transition.instance !== null && transition.session === null) {
      // Server reported hello(session: null) — clear active handle, staged record, and non-terminal lastObserved so attach() cannot resurrect.
      this.currentActiveHandle = null;
      this.currentStagedOp = null;
      if (this.lastObserved !== null && this.lastObserved.terminalState === null) {
        this.lastObserved = null;
      }
      if (this.pendingStart && transition.instance !== this.pendingStart.baseline.instance) {
        this.pendingStart.sawDifferentInstance = true;
        pendingNeedsUpdate = true;
      }
    }

    const notifyRevision = this.bumpRevisionDeferred();
    return () => {
      if (pendingNeedsUpdate) {
        this.updateAwaitingNewRun();
      }
      notifyRevision();
      if (pendingNeedsUpdate) {
        this.pendingStart?.onUpdate();
      }
    };
  }

  /** Returns the memoized RunHandle while the current run is active, or null when idle/stopping/ended/crashed. */
  current(): RunHandle | null {
    const s = this.deps.status.get();
    const session = this.deps.low.session.session.get();
    if (
      !isActiveRunState(s.run) ||
      s.target === null ||
      session === null ||
      session.id !== s.target.run_id ||
      !isRunActive(session) ||
      session.result !== null
    ) {
      this.currentActiveHandle = null;
      return null;
    }
    const target = s.target;
    if (
      this.currentActiveHandle !== null &&
      sameRunTarget(this.currentActiveHandle.target, target) &&
      !this.currentActiveHandle.isReplaced() &&
      this.currentActiveHandle.knownTerminalState() === null
    ) {
      return this.currentActiveHandle;
    }
    const handle = new RunHandleImpl(this, {
      target,
      file: session.file ?? s.file,
      readOnlyUnknown: false,
      replaced: false,
      terminalState: null,
      terminalResult: null,
      timelineUrl: session.timelineUrl ?? null,
      simMs: simMsOf(session),
      stagedOperation: this.stagedOperationFor(target),
      recordedCan: extractRecordedCan(session),
    });
    this.currentRunTarget = copyTarget(target);
    this.currentActiveHandle = handle;
    this.registerLiveHandle(handle);
    return handle;
  }

  /** Attaches to an explicit RunTarget. Unknown targets stay permanently read-only and never auto-promote. */
  attach(rawTarget: RunTarget): RunHandle {
    const target = validateTargetArg(rawTarget);
    const currentTarget = this.deps.low.session.currentTarget();
    if (sameRunTarget(currentTarget, target)) {
      const s = this.deps.status.get();
      const session = this.deps.low.session.session.get();
      const isLiveCurrent =
        isActiveRunState(s.run) &&
        sameRunTarget(s.target, target) &&
        session !== null &&
        session.id === target.run_id &&
        isRunActive(session) &&
        session.result === null;
      if (
        isLiveCurrent &&
        this.currentActiveHandle !== null &&
        sameRunTarget(this.currentActiveHandle.target, target) &&
        !this.currentActiveHandle.isReplaced() &&
        this.currentActiveHandle.knownTerminalState() === null
      ) {
        return this.currentActiveHandle;
      }
      const snap = session ? extractSessionSnapshot(target.instance, session) : null;
      const handle = new RunHandleImpl(this, {
        target,
        file: snap?.file ?? s.file,
        readOnlyUnknown: false,
        replaced: false,
        terminalState: snap?.terminalState ?? null,
        terminalResult: snap?.terminalResult ?? null,
        timelineUrl: snap?.timeline_url ?? null,
        simMs: snap?.sim_ms ?? null,
        stagedOperation: this.stagedOperationFor(target),
        recordedCan: snap?.recordedCan ?? null,
      });
      this.currentRunTarget = copyTarget(target);
      if (isLiveCurrent) {
        this.currentActiveHandle = handle;
      }
      this.registerLiveHandle(handle);
      return handle;
    }
    if (this.lastObserved !== null && sameRunTarget(this.lastObserved.target, target)) {
      const obs = this.lastObserved;
      return new RunHandleImpl(this, {
        target,
        file: obs.file,
        readOnlyUnknown: false,
        replaced:
          obs.terminalState === null ||
          (currentTarget !== null && !sameRunTarget(currentTarget, target)),
        terminalState: obs.terminalState,
        terminalResult: obs.terminalResult,
        timelineUrl: obs.timeline_url,
        simMs: obs.sim_ms,
        stagedOperation: this.stagedOperationFor(target),
        recordedCan: obs.recordedCan,
      });
    }
    // Unknown target: permanent read-only handle that NEVER auto-promotes even if a run with the same target appears later.
    return new RunHandleImpl(this, {
      target,
      file: null,
      readOnlyUnknown: true,
      replaced: false,
      terminalState: null,
      terminalResult: null,
      timelineUrl: null,
      simMs: null,
      stagedOperation: null,
    });
  }

  private createHandleFromObserved(snap: ObservedRunSnapshot): RunHandleImpl {
    const currentTarget = this.deps.low.session.currentTarget();
    const isCurrent = sameRunTarget(currentTarget, snap.target);
    const handle = new RunHandleImpl(this, {
      target: snap.target,
      file: snap.file,
      readOnlyUnknown: false,
      replaced: !isCurrent,
      terminalState: snap.terminalState,
      terminalResult: snap.terminalResult,
      timelineUrl: snap.timeline_url,
      simMs: snap.sim_ms,
      stagedOperation: null,
      recordedCan: snap.recordedCan,
    });
    if (isCurrent) {
      this.registerLiveHandle(handle);
    }
    return handle;
  }

  // --- High-level start() ---------------------------------------------------------------------

  start(intent: Intent = {}, rawOptions?: RunStartOptions): Promise<RunHandle> {
    if (this.deps.isClosed()) {
      return Promise.reject(
        new ActionError('closed', 'the client was closed before start was sent', 'refused'),
      );
    }
    if (!isPlainObject(intent)) {
      return Promise.reject(
        new ActionError('invalid-argument', 'the intent of run.start must be an object', 'refused'),
      );
    }
    let options: RunStartOptions;
    try {
      options = validateRunStartOptions(rawOptions);
    } catch (err) {
      return Promise.reject(this.deps.actions.record(actionError(err)));
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        new ActionError('aborted', 'start was aborted before it was sent', 'refused'),
      );
    }
    const intentCheck = this.deps.actions.validateIntentFields(intent);
    if (intentCheck instanceof ActionError) {
      return Promise.reject(this.deps.actions.record(intentCheck));
    }

    const token = this.deps.lifecycleGate.tryAcquire();
    if (token === null || this.deps.low.run.starting.get()) {
      if (token !== null) this.deps.lifecycleGate.release(token);
      return Promise.reject(
        this.deps.actions.record(
          new ActionError('busy', 'another start operation is already in progress', 'refused'),
        ),
      );
    }
    const release = () => this.deps.lifecycleGate.release(token);
    try {
      const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;
      const guard = Object.getOwnPropertyDescriptor(options, launchStartGuard)?.value as
        LaunchStartGuard | undefined;
      const pinned = copyLaunchIntent(intent);
      if (pinned.disable) pinned.disable = [...pinned.disable];
      if (pinned.enable) pinned.enable = [...pinned.enable];
      if (pinned.manual) pinned.manual = [...pinned.manual];
      if (pinned.record) pinned.record = [...pinned.record];
      if (pinned.params) pinned.params = { ...pinned.params };
      if (pinned.connect) pinned.connect = { ...pinned.connect };
      return this.executeNewStart(
        pinned,
        { ...options },
        {
          deadline,
          launchGuard: typeof guard === 'function' ? guard : undefined,
        },
      ).finally(release);
    } catch (error) {
      release();
      return Promise.reject(error);
    }
  }

  private remainingMs(deadline: number | undefined): number | undefined {
    if (deadline === undefined) return undefined;
    return deadline - Date.now();
  }

  private checkOnlineSync(
    opLabel: string,
    signal: AbortSignalLike | undefined,
    deadline: number | undefined,
    verifiedPin?: { readonly instance: string; readonly target: RunTarget | null },
  ): ActionError | null {
    if (this.deps.isClosed()) {
      return new ActionError(
        'closed',
        `the client was closed before ${opLabel} was sent`,
        'refused',
      );
    }
    if (signal?.aborted) {
      return new ActionError('aborted', `${opLabel} was aborted before it was sent`, 'refused');
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      return this.deps.actions.record(
        new ActionError('timeout', `${opLabel} timed out before it was sent`, 'refused'),
      );
    }
    const s1 = this.deps.snapshot();
    const link1 = linkOf(s1);
    if (link1 === 'rejected' || link1 === 'incompatible') {
      const why = linkProblem(s1);
      return this.deps.actions.record(new ActionError(link1, why?.message ?? link1, 'refused'));
    }
    if (verifiedPin !== undefined) {
      const curInstance = this.deps.low.session.currentInstance();
      const curTarget = this.deps.low.session.currentTarget();
      if (
        curInstance !== verifiedPin.instance ||
        !sameOptionalRunTarget(verifiedPin.target, curTarget)
      ) {
        return this.deps.actions.record(
          new ActionError(
            'session-changed',
            `the target run changed before ${opLabel} was sent`,
            'refused',
          ),
        );
      }
    }
    if (link1 !== 'online') {
      const why = linkProblem(s1);
      return this.deps.actions.record(
        new ActionError(
          link1 === 'connecting' ? 'offline' : link1,
          why?.message ?? link1,
          'refused',
        ),
      );
    }
    return null;
  }

  private async ensureOnlineForLifecycle(
    opLabel: string,
    signal: AbortSignalLike | undefined,
    deadline: number | undefined,
    entryInstance: string | null,
    entryTarget: RunTarget | null,
  ): Promise<{ readonly instance: string; readonly target: RunTarget | null }> {
    if (this.deps.isClosed()) {
      throw new ActionError(
        'closed',
        `the client was closed before ${opLabel} was sent`,
        'refused',
      );
    }
    if (signal?.aborted) {
      throw new ActionError('aborted', `${opLabel} was aborted before it was sent`, 'refused');
    }
    const s0 = this.deps.snapshot();
    const link0 = linkOf(s0);
    if (link0 === 'rejected' || link0 === 'incompatible' || link0 === 'offline') {
      const why = linkProblem(s0);
      throw this.deps.actions.record(new ActionError(link0, why?.message ?? link0, 'refused'));
    }
    const isInitialUnidentified = entryInstance === null && entryTarget === null;
    const syncEntryTarget = isInitialUnidentified ? null : entryTarget;
    let pin: WaitSyncResult | null = null;
    if (link0 === 'connecting') {
      const budget = this.remainingMs(deadline);
      if (budget !== undefined && budget <= 0) {
        throw this.deps.actions.record(
          new ActionError('timeout', `${opLabel} timed out waiting for initial sync`, 'refused'),
        );
      }
      pin = await this.deps.actions.waitForSync(
        opLabel,
        true,
        undefined,
        signal,
        budget,
        syncEntryTarget,
      );
    }
    if (this.deps.isClosed()) {
      throw new ActionError(
        'closed',
        `the client was closed before ${opLabel} was sent`,
        'refused',
      );
    }
    if (signal?.aborted) {
      throw new ActionError('aborted', `${opLabel} was aborted before it was sent`, 'refused');
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      throw this.deps.actions.record(
        new ActionError('timeout', `${opLabel} timed out before it was sent`, 'refused'),
      );
    }
    const s1 = this.deps.snapshot();
    const link1 = linkOf(s1);
    // Preserve rejected/incompatible precedence over session-changed.
    if (link1 === 'rejected' || link1 === 'incompatible') {
      const why = linkProblem(s1);
      throw this.deps.actions.record(new ActionError(link1, why?.message ?? link1, 'refused'));
    }
    const expectedInstance = isInitialUnidentified
      ? (pin?.instance ?? pin?.target?.instance ?? null)
      : entryInstance;
    const expectedTarget = isInitialUnidentified ? (pin?.target ?? null) : entryTarget;
    const curInstance = this.deps.low.session.currentInstance();
    const curTarget = this.deps.low.session.currentTarget();
    const shouldVerifyPin = !isInitialUnidentified || (pin !== null && pin.pinned);
    if (
      shouldVerifyPin &&
      ((expectedInstance !== null && curInstance !== expectedInstance) ||
        !sameOptionalRunTarget(expectedTarget, curTarget))
    ) {
      throw this.deps.actions.record(
        new ActionError(
          'session-changed',
          `the target run changed before ${opLabel} was sent`,
          'refused',
        ),
      );
    }
    if (link1 !== 'online') {
      const why = linkProblem(s1);
      throw this.deps.actions.record(
        new ActionError(
          link1 === 'connecting' ? 'offline' : link1,
          why?.message ?? link1,
          'refused',
        ),
      );
    }
    if (curInstance === null) {
      throw this.deps.actions.record(
        new ActionError('offline', 'server instance is not synced yet', 'refused'),
      );
    }
    return {
      instance: curInstance,
      target: curTarget ? copyTarget(curTarget) : null,
    };
  }

  /**
   * Single pure fresh-start readiness evaluator shared across hold waiting, pre-write/sending/post-write
   * checks, pre-Resume send guard, paused ready, normal ready, and final pre-return verification.
   */
  private evaluateFreshStart(
    T: RunTarget,
    L: number,
    deadline: number | undefined,
    phase: FreshStartPhase,
    ctx: FreshStartEvalContext,
  ): FreshStartEvalResult {
    const label = phaseIsStep0(phase)
      ? 'Step-0 parameter staging'
      : phase === 'paused-ready'
        ? 'the paused start'
        : 'the run start';

    if (this.deps.isClosed()) {
      return {
        kind: 'fail',
        code: 'closed',
        message: `the client was closed before ${label} completed`,
        record: false,
      };
    }
    if (ctx.signal?.aborted) {
      return {
        kind: 'fail',
        code: 'aborted',
        message: `${label} was aborted before completion`,
        record: false,
      };
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      return {
        kind: 'fail',
        code: 'timeout',
        message: `${label} timed out before completion`,
        record: true,
      };
    }
    const s = this.deps.status.get();
    if (s.link === 'rejected' || s.link === 'incompatible') {
      return {
        kind: 'fail',
        code: s.link,
        message: s.problem?.message ?? s.link,
        record: true,
      };
    }
    if (this.deps.connectionEpoch.get() !== L || s.link !== 'online') {
      return {
        kind: 'fail',
        code: 'offline',
        message: s.problem?.message ?? `the WebSocket connection dropped before ${label} completed`,
        record: true,
      };
    }
    if (!sameRunTarget(this.deps.low.session.currentTarget(), T)) {
      if (ctx.terminalState === 'crashed') {
        return {
          kind: 'fail',
          code: 'launcher-crashed',
          message: ctx.terminalResult?.message ?? `launcher crashed before ${label} completed`,
          record: true,
        };
      }
      if (ctx.terminalState === 'ended') {
        return {
          kind: 'fail',
          code: ctx.terminalResult?.ok ? 'ended' : 'run-failed',
          message: ctx.terminalResult?.message ?? `the run ended before ${label} completed`,
          record: true,
        };
      }
      return {
        kind: 'fail',
        code: 'session-changed',
        message: `another run replaced the target run before ${label} completed`,
        record: true,
      };
    }
    if (s.run === 'crashed') {
      return {
        kind: 'fail',
        code: 'launcher-crashed',
        message:
          s.result?.message ?? s.problem?.message ?? `launcher crashed before ${label} completed`,
        record: true,
      };
    }
    if (s.run === 'ended') {
      return {
        kind: 'fail',
        code: s.result?.ok ? 'ended' : 'run-failed',
        message: s.result?.message ?? `the run ended before ${label} completed`,
        record: true,
      };
    }
    if (
      s.run === 'stopping' ||
      this.deps.low.run.currentStopping.get() !== null ||
      sameRunTarget(clientPartsOf(this.deps.low)?.runControl.sentDuringStart ?? null, T)
    ) {
      return {
        kind: 'fail',
        code: 'stopping',
        message: `the run is stopping before ${label} completed`,
        record: true,
      };
    }

    const session = this.deps.low.session.session.get();
    if (!session || session.id !== T.run_id) {
      return { kind: 'wait', reason: `waiting for run '${T.run_id}' session registration` };
    }
    if (!isRunActive(session) || session.result !== null) {
      return {
        kind: 'fail',
        code: session.result?.ok ? 'ended' : 'run-failed',
        message: session.result?.message ?? `the run ended before ${label} completed`,
        record: true,
      };
    }

    const vars = this.deps.low.variables.state.get();
    if (vars.run_id !== T.run_id) {
      return { kind: 'wait', reason: `waiting for run '${T.run_id}' variables registration` };
    }
    if (vars.initial.state === 'failed') {
      const init = vars.initial;
      const msg =
        init.reason ??
        (init.peer
          ? `initial catalog failed for ${init.peer} (${init.code})`
          : `initial catalog failed (${init.code})`);
      return {
        kind: 'fail',
        code: 'not-ready',
        message: msg,
        record: true,
        extraDetail: {
          initial: init,
          initial_code: init.code,
          ...(init.peer !== null ? { peer: init.peer } : {}),
        },
      };
    }
    if (vars.status === 'failed' || vars.status === 'ended') {
      return {
        kind: 'fail',
        code: 'not-ready',
        message:
          vars.reason ?? `variables failed to initialize or run ended before ${label} completed`,
        record: true,
      };
    }

    // For holding phases, detect hold release / time advance immediately even while initial catalog is pending,
    // without confusing announced/preview `paused` during starting/waiting with hold release.
    if (phaseRequiresHolding(phase)) {
      const ls = session.launcherState ?? null;
      const simMs = simMsOf(session);
      const releaseCode = phaseIsStep0(phase) ? 'parameter' : 'interrupted';
      if (s.run === 'running' || (simMs !== null && simMs > 0)) {
        return {
          kind: 'fail',
          code: releaseCode,
          message: phaseIsStep0(phase)
            ? 'the run advanced past t=0 before Step-0 parameters could be staged'
            : 'another actor resumed the run before the paused start completed',
          record: true,
        };
      }
      if (ls?.paused_at_ns !== null && ls?.paused_at_ns !== undefined && ls.paused_at_ns > 0n) {
        return {
          kind: 'fail',
          code: releaseCode,
          message: phaseIsStep0(phase)
            ? 'the run advanced past t=0 before Step-0 parameters could be staged'
            : 'the run paused after advancing past 0 ns before the paused start completed',
          record: true,
        };
      }
      if (
        ls?.holding === false &&
        (ctx.sawHolding ||
          (s.run === 'paused' && ls.paused_at_ns !== null && ls.paused_at_ns !== undefined))
      ) {
        return {
          kind: 'fail',
          code: releaseCode,
          message: phaseIsStep0(phase)
            ? 'the run left initial holding before Step-0 parameters could be staged'
            : 'the run left initial holding before the paused start completed',
          record: true,
        };
      }
      if (
        ls?.paused === false &&
        (ctx.sawHolding || ctx.sawRealPaused || ctx.allowPrePausedTransition === false)
      ) {
        return {
          kind: 'fail',
          code: releaseCode,
          message: phaseIsStep0(phase)
            ? 'the run left initial holding before Step-0 parameters could be staged'
            : 'another actor resumed the run before the paused start completed',
          record: true,
        };
      }
    }

    if (vars.status !== 'ready' || vars.initial.state !== 'ready') {
      return { kind: 'wait', reason: 'waiting for variable catalog and initial catalog readiness' };
    }

    if (phaseRequiresHolding(phase)) {
      if (s.run !== 'paused' || !isRealPausedStopPoint(session)) {
        return { kind: 'wait', reason: 'waiting for initial holding at 0 ns' };
      }
      return { kind: 'pass', session };
    }

    if (s.run === 'running' || s.run === 'paused') {
      return { kind: 'pass', session };
    }
    return { kind: 'wait', reason: 'waiting for run to enter running or paused' };
  }

  private freshStartError(
    T: RunTarget,
    ctx: FreshStartEvalContext,
    code: string,
    message: string,
    record: boolean,
    extraDetail?: Record<string, unknown>,
    operation?: OperationView | null,
    outcome: 'refused' | 'unknown' = 'unknown',
  ): ActionError {
    const seq = ctx.stagedOperation?.seq ?? ctx.stagedSeq;
    const op =
      operation !== undefined
        ? operation
        : ctx.stagedOperation !== undefined
          ? readLatestOperation(ctx.stagedOperation, T.run_id)
          : seq !== undefined
            ? unknownOperationView(T.run_id, seq)
            : null;
    const detail = {
      ...makeLifecycleDetail(T, ctx.stage, seq),
      ...(extraDetail ?? {}),
    };
    const err = new ActionError(code, message, outcome, [], detail, op);
    return record ? this.deps.actions.record(err) : err;
  }

  /**
   * Synchronously requires `evaluateFreshStart` to return `pass`. Any `wait` or `fail` right before
   * sending or right before returning is rejected as invalidated.
   */
  private assertFreshStartPass(
    T: RunTarget,
    L: number,
    deadline: number | undefined,
    phase: FreshStartPhase,
    ctx: FreshStartEvalContext,
    operation?: OperationView | null,
  ): SessionView {
    const res = this.evaluateFreshStart(T, L, deadline, phase, {
      ...ctx,
      allowPrePausedTransition: false,
    });
    if (res.kind === 'pass') return res.session;
    if (res.kind === 'fail') {
      throw this.freshStartError(
        T,
        ctx,
        res.code,
        res.message,
        res.record,
        res.extraDetail,
        operation,
      );
    }
    const waitCode = phaseRequiresHolding(phase)
      ? this.deps.low.variables.state.get().status !== 'ready' ||
        this.deps.low.variables.state.get().initial.state !== 'ready'
        ? 'not-ready'
        : phaseIsStep0(phase)
          ? 'parameter'
          : 'interrupted'
      : 'not-ready';
    throw this.freshStartError(
      T,
      ctx,
      waitCode,
      `fresh start invalidated (${res.reason})`,
      true,
      undefined,
      operation,
    );
  }

  /**
   * Single unified waiter for fresh-start readiness (holding for Step-0, paused ready, and normal ready).
   * Re-evaluates immediately after subscribing and cleans up every subscription, close hook, abort listener,
   * and timer on every exit path.
   */
  private waitFreshStart(
    T: RunTarget,
    L: number,
    deadline: number,
    phase: FreshStartPhase,
    ctx: FreshStartEvalContext,
  ): Promise<SessionView> {
    return new Promise<SessionView>((resolve, reject) => {
      const failWith = (
        code: string,
        message: string,
        record: boolean,
        extraDetail?: Record<string, unknown>,
      ) => this.freshStartError(T, ctx, code, message, record, extraDetail);

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unregisterClose: (() => void) | undefined;
      const cleanups: (() => void)[] = [];
      const targetLauncherState = () => {
        if (!sameRunTarget(this.deps.low.session.currentTarget(), T)) return null;
        const curSession = this.deps.low.session.session.get();
        return curSession?.id === T.run_id ? curSession.launcherState : null;
      };
      const initialLs = targetLauncherState();
      const observe = {
        sawHolding: ctx.sawHolding === true || initialLs?.holding === true,
        sawRealPaused:
          ctx.sawRealPaused === true ||
          (initialLs?.paused === true &&
            initialLs.paused_at_ns !== null &&
            initialLs.paused_at_ns !== undefined),
      };
      const closeHook = this.deps.makeCloseHook(
        'the client was closed before the run start completed',
        'unknown',
      );

      const finish = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        timer = undefined;
        unregisterClose?.();
        unregisterClose = undefined;
        for (const off of cleanups) off();
        cleanups.length = 0;
        if (ctx.signal) {
          try {
            ctx.signal.removeEventListener('abort', onAbort);
          } catch {
            // Ignore removeEventListener errors during cleanup.
          }
        }
        done();
      };

      const onAbort = () =>
        finish(() =>
          reject(failWith('aborted', 'start was aborted before readiness completed', false)),
        );

      const check = () => {
        if (settled) return;
        const ls = targetLauncherState();
        if (ls?.holding === true) observe.sawHolding = true;
        if (ls?.paused === true && ls.paused_at_ns !== null && ls.paused_at_ns !== undefined) {
          observe.sawRealPaused = true;
        }
        const res = this.evaluateFreshStart(T, L, deadline, phase, {
          ...ctx,
          sawHolding: observe.sawHolding,
          sawRealPaused: observe.sawRealPaused,
        });
        if (res.kind === 'pass') {
          finish(() => resolve(res.session));
        } else if (res.kind === 'fail') {
          finish(() => reject(failWith(res.code, res.message, res.record, res.extraDetail)));
        }
      };

      // Subscribe first, then evaluate on current snapshot so no transition is missed.
      for (const src of [
        this.deps.status,
        this.deps.clock,
        this.deps.low.session.session,
        this.deps.low.variables.state,
        this.deps.connectionEpoch,
        this.deps.low.run.currentStopping,
      ]) {
        cleanups.push(src.subscribe(check));
      }
      unregisterClose = closeHook.register(() =>
        finish(() => reject(failWith('closed', closeHook.error().message, false))),
      );
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      check();

      if (!settled) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          finish(() =>
            reject(failWith('timeout', 'timed out waiting for fresh start readiness', true)),
          );
          return;
        }
        timer = setTimeout(
          () =>
            finish(() =>
              reject(
                failWith(
                  'timeout',
                  `timed out waiting for fresh start readiness (${remainingMs / 1000} s)`,
                  true,
                ),
              ),
            ),
          Math.min(remainingMs, TIMER_MAX_MS),
        );
        (timer as { unref?: () => void }).unref?.();
      }
    });
  }

  private executeNewStart(
    intent: Intent,
    options: RunStartOptions,
    cfg: {
      readonly deadline: number | undefined;
      readonly launchGuard: LaunchStartGuard | undefined;
    },
  ): Promise<RunHandle> {
    const signal = options.signal;
    const waitUntil = options.waitUntil ?? 'accepted';
    let parsedParams: ReturnType<typeof parseStagedParameters>;
    try {
      parsedParams =
        options.parameters !== undefined ? parseStagedParameters(options.parameters) : [];
      readStartPaused(intent.start_paused, false);
    } catch (err) {
      return Promise.reject(this.deps.actions.record(actionError(err)));
    }
    const hasParams = parsedParams.length > 0;

    // Reject malformed parameters and incompatible scenarios before sync.
    const scenarioRequested =
      typeof intent.scenario === 'string' && intent.scenario.trim().length > 0;
    if (hasParams && scenarioRequested) {
      return Promise.reject(
        this.deps.actions.record(
          new ActionError(
            'staged-parameters-with-scenario',
            'Step-0 parameters cannot be combined with a scenario run: pass scenario overrides via intent.params instead, or run a manual simulation with runUntilMs',
            'refused',
          ),
        ),
      );
    }
    if (intent.start_paused === true && scenarioRequested) {
      return Promise.reject(
        this.deps.actions.record(
          new ActionError(
            'start-paused-with-scenario',
            'cannot start paused with a static scenario, which writes its initial values before the first step',
            'refused',
          ),
        ),
      );
    }

    // Never queue a new start behind an active or finishing run during sync.
    const busy = this.deps.actions.refuseActiveStart();
    if (busy) return Promise.reject(this.deps.actions.record(busy));

    // 2. Ensure synced WS registration for if_current (synchronous when already online!).
    const entryInstance = this.deps.low.session.currentInstance();
    const entryTarget = this.deps.low.session.currentTarget();
    const proceed = (verifiedPin?: {
      readonly instance: string;
      readonly target: RunTarget | null;
    }) =>
      this.dispatchAndCompleteNewStart(
        intent,
        options,
        cfg,
        waitUntil,
        parsedParams,
        hasParams,
        verifiedPin,
      );
    if (linkOf(this.deps.snapshot()) === 'connecting') {
      return this.ensureOnlineForLifecycle(
        'start',
        signal,
        cfg.deadline,
        entryInstance,
        entryTarget,
      ).then((pin) => proceed(pin));
    }
    const onlineErr = this.checkOnlineSync('start', signal, cfg.deadline);
    if (onlineErr) return Promise.reject(onlineErr);
    return proceed();
  }

  private async dispatchAndCompleteNewStart(
    intent: Intent,
    options: RunStartOptions,
    cfg: {
      readonly deadline: number | undefined;
      readonly launchGuard: LaunchStartGuard | undefined;
    },
    waitUntil: 'accepted' | 'ready',
    parsedParams: ReturnType<typeof parseStagedParameters>,
    hasParams: boolean,
    verifiedPin?: { readonly instance: string; readonly target: RunTarget | null },
  ): Promise<RunHandle> {
    const signal = options.signal;

    if (verifiedPin !== undefined) {
      const postSyncErr = this.checkOnlineSync('start', signal, cfg.deadline, verifiedPin);
      if (postSyncErr) throw postSyncErr;
    }

    // 4. Construct RunRequest with GUI-only conditional start `if_current` (never in Intent or CheckRequest).
    const syncedInstance = this.deps.low.session.currentInstance();
    if (syncedInstance === null) {
      throw this.deps.actions.record(
        new ActionError('offline', 'server instance is not synced yet', 'refused'),
      );
    }
    const syncedRunId = this.deps.low.session.session.get()?.id ?? null;
    const ifCurrent: RunStartCondition = {
      instance: syncedInstance,
      run_id: syncedRunId,
    };

    const baseRequest = this.deps.actions.buildRunRequest(intent, options.file);
    if (baseRequest instanceof ActionError) {
      throw this.deps.actions.record(baseRequest);
    }
    const keepPaused = baseRequest.start_paused === true;
    const requestWithCondition = {
      ...baseRequest,
      if_current: ifCurrent,
      ...(options.expect_xl ? { expect_xl: cloneAndValidateExpectXl(options.expect_xl) } : {}),
      ...(cfg.launchGuard?.reset ? { reset_from_current: true } : {}),
      ...(hasParams ? { start_paused: true, requires_step0: true } : {}),
    };

    // 5. Register pendingStart observation BEFORE physical POST api/run so pre-Ack WS sessions (including
    //    fast-finishing A + immediate B in a single batch) are captured cleanly without overwriting current.
    const linkEpochAtStart = this.deps.connectionEpoch.get();
    let resolvePendingUpdate: (() => void) | null = null;
    const pending: PendingStartObservation = {
      baseline: ifCurrent,
      ack: null,
      firstObserved: null,
      matchedObserved: null,
      sawOtherTargetAfterBaseline: false,
      sawDifferentInstance: false,
      onUpdate: () => {
        resolvePendingUpdate?.();
      },
    };
    this.setPendingStart(pending);

    let ack: RunAck;
    try {
      const rem = this.remainingMs(cfg.deadline);
      if (rem !== undefined && rem <= 0) {
        throw this.deps.actions.record(
          new ActionError('timeout', 'start timed out before it was sent', 'refused'),
        );
      }
      // Recheck after staging the pending observation and before dispatch.
      const recheckLink = linkOf(this.deps.snapshot());
      if (this.deps.isClosed()) {
        throw new ActionError('closed', 'the client was closed before start was sent', 'refused');
      }
      if (signal?.aborted) {
        throw new ActionError('aborted', 'start was aborted before it was sent', 'refused');
      }
      if (recheckLink !== 'online') {
        throw this.deps.actions.record(
          new ActionError(
            recheckLink === 'connecting' ? 'offline' : recheckLink,
            linkProblem(this.deps.snapshot())?.message ?? recheckLink,
            'refused',
          ),
        );
      }
      if (
        this.deps.low.session.currentInstance() !== ifCurrent.instance ||
        (this.deps.low.session.session.get()?.id ?? null) !== ifCurrent.run_id
      ) {
        throw this.deps.actions.record(
          new ActionError(
            'session-changed',
            'the registered run changed before start was sent',
            'refused',
          ),
        );
      }

      // Send POST api/run (never retries unconditionally without if_current!).
      ack = await this.deps.actions.dispatchStart(requestWithCondition, {
        ...(signal !== undefined ? { signal } : {}),
        ...(rem !== undefined ? { timeoutMs: rem } : {}),
        ...(cfg.launchGuard !== undefined ? { launchGuard: cfg.launchGuard } : {}),
        onAck: (received) => {
          pending.ack = copyTarget(received);
          this.updateAwaitingNewRun();
        },
      });
    } catch (err) {
      if (this.pendingStart === pending) this.setPendingStart(null);
      throw err;
    }

    // 6. Ack received! Wait for BOTH Ack and SessionFeed registration of the exact same T = (instance, run_id).
    const ackTarget = copyTarget(ack);

    let acceptedSnap: ObservedRunSnapshot;
    try {
      acceptedSnap = await this.waitForStartRegistration(
        pending,
        ackTarget,
        signal,
        cfg.deadline,
        (cb) => {
          resolvePendingUpdate = cb;
        },
      );
    } finally {
      resolvePendingUpdate = null;
      if (this.pendingStart === pending) this.setPendingStart(null);
    }

    // 7. Create RunHandle for accepted T.
    const handle = this.createHandleFromObserved(acceptedSnap);

    // Allocate a single absolute deadline once for fresh-start readiness (Step-0 and/or waitUntil:'ready').
    // Never inflate short per-RPC timeouts when caller omitted timeoutMs.
    const needsFreshReadiness = hasParams || waitUntil === 'ready';
    const readinessDeadline = needsFreshReadiness
      ? (cfg.deadline ?? Date.now() + Math.max(this.deps.answerTimeoutMs, 30_000))
      : cfg.deadline;

    // 8. If Step-0 parameters were specified, stage them ONLY on the new run's initial holding on same (T, L).
    //    NO automatic stop on any post-start failure, NO auto-stage/resume after disconnect!
    if (hasParams) {
      const markMissingParams = () => {
        const ctl = clientPartsOf(this.deps.low)?.runControl;
        if (ctl) ctl.missingParameters = ackTarget;
      };
      try {
        await this.waitFreshStart(ackTarget, linkEpochAtStart, readinessDeadline!, 'hold-step0', {
          signal,
          stage: 'wait-holding',
          allowPrePausedTransition: true,
          terminalState: acceptedSnap.terminalState,
          terminalResult: acceptedSnap.terminalResult,
        });
      } catch (err) {
        markMissingParams();
        throw err;
      }

      // Reusable pre-send Step-0 gate: checks link write refusal AND single fresh-start evaluator (`stage-write`).
      // Any `wait` or `fail` right before sending is rejected (0 write POSTs).
      const step0WriteGate = (): ActionError | null => {
        const linkErr = this.deps.refuseWriteForLink();
        if (linkErr) return linkErr;
        const res = this.evaluateFreshStart(
          ackTarget,
          linkEpochAtStart,
          readinessDeadline,
          'stage-write',
          {
            signal,
            stage: 'stage',
            allowPrePausedTransition: false,
          },
        );
        if (res.kind === 'pass') return null;
        if (res.kind === 'fail') {
          return new ActionError(res.code, res.message, 'refused', [], {
            ...makeLifecycleDetail(ackTarget, 'stage'),
            ...(res.extraDetail ?? {}),
          });
        }
        return new ActionError(
          'not-ready',
          `Step-0 parameter staging invalidated (${res.reason})`,
          'refused',
          [],
          makeLifecycleDetail(ackTarget, 'stage'),
        );
      };

      // Final synchronous pre-send guard BEFORE reading peers / validating targets & values.
      let stageSession: SessionView;
      try {
        stageSession = this.assertFreshStartPass(
          ackTarget,
          linkEpochAtStart,
          readinessDeadline,
          'stage-write',
          { signal, stage: 'stage' },
        );
      } catch (err) {
        markMissingParams();
        throw err;
      }

      // Full pre-write validation: step0_eligible FIRST, then unknown-variable, role/writable, type/enum/range.
      // If ANY item is invalid, issue ZERO POST api/write requests!
      const step0Peers = this.deps.low.variables.state.get().peers;
      const validatedBatch = validateStagedBatchForRun(
        parsedParams,
        step0Peers,
        stageSession,
        makeLifecycleDetail(ackTarget, 'stage'),
      );
      if ('error' in validatedBatch) {
        markMissingParams();
        throw this.deps.actions.record(validatedBatch.error);
      }

      // Pin per-peer targets from the exact Step-0 catalog snapshot before enqueueing.
      const capturedTargets = capturePeerTargets(step0Peers, Object.keys(validatedBatch.grouped));
      if ('missingPeer' in capturedTargets) {
        markMissingParams();
        throw this.deps.actions.record(
          new ActionError(
            'missing-target',
            `cannot write Step-0 parameter for peer '${capturedTargets.missingPeer}': missing target identity (incarnation/connection_id)`,
            'refused',
            [],
            makeLifecycleDetail(ackTarget, 'stage'),
          ),
        );
      }

      const remCallerWrite = this.remainingMs(cfg.deadline);
      const remReadinessWrite = readinessDeadline! - Date.now();
      if (remReadinessWrite <= 0) {
        markMissingParams();
        throw this.deps.actions.record(
          new ActionError(
            'timeout',
            'start timed out before Step-0 parameters were sent',
            'unknown',
            [],
            makeLifecycleDetail(ackTarget, 'stage'),
          ),
        );
      }
      // Keep default per-RPC write timeout when caller omitted timeoutMs; clamp to readinessDeadline.
      const writeTimeoutMs =
        remCallerWrite !== undefined
          ? Math.max(1, remCallerWrite)
          : remReadinessWrite < this.deps.answerTimeoutMs
            ? Math.max(1, remReadinessWrite)
            : undefined;

      let queued: FrontQueuedOperation;
      try {
        queued = await enqueueFrontVariables(
          this.deps.low,
          validatedBatch.grouped,
          step0WriteGate,
          {
            targets: capturedTargets.targets,
            ...(signal !== undefined ? { signal } : {}),
            ...(writeTimeoutMs !== undefined ? { timeoutMs: writeTimeoutMs } : {}),
          },
          ackTarget,
          readinessDeadline,
          true, // requireAllQueued: require all_queued === true AND valid seq
        );
      } catch (err) {
        markMissingParams();
        const ae = actionError(err, ackTarget.run_id);
        const detail = {
          ...(isPlainObject(ae.detail) ? ae.detail : {}),
          ...makeLifecycleDetail(ackTarget, 'stage', ae.operation?.seq),
        };
        const wrapped = new ActionError(
          ae.code,
          ae.message,
          'unknown',
          ae.findings,
          detail,
          ae.operation,
        );
        throw ae.code === 'closed' || ae.code === 'aborted'
          ? wrapped
          : this.deps.actions.record(wrapped);
      }

      this.recordStagedOperation(ackTarget, queued, handle);

      // Re-evaluate after write response (catches stop-sent, WS drop, initial.failed, hold-release, close/abort).
      const postWriteOp = readLatestOperation(queued, ackTarget.run_id);
      this.assertFreshStartPass(
        ackTarget,
        linkEpochAtStart,
        readinessDeadline,
        keepPaused && waitUntil === 'ready' ? 'paused-ready' : 'stage-write',
        {
          signal,
          stage: keepPaused && waitUntil === 'ready' ? 'wait-paused' : 'stage',
          stagedOperation: queued,
        },
        postWriteOp,
      );

      if (!keepPaused) {
        // Re-evaluate before setting up applied watcher and sending Resume ONCE.
        this.assertFreshStartPass(
          ackTarget,
          linkEpochAtStart,
          readinessDeadline,
          'resume-send',
          { signal, stage: 'resume', stagedOperation: queued },
          postWriteOp,
        );

        const remCallerResume = this.remainingMs(cfg.deadline);
        const remReadinessResume = readinessDeadline! - Date.now();
        if (remReadinessResume <= 0) {
          throw this.deps.actions.record(
            new ActionError(
              'timeout',
              'start timed out before resuming after Step-0 staging',
              'unknown',
              [],
              makeLifecycleDetail(ackTarget, 'resume', queued.seq),
              postWriteOp,
            ),
          );
        }
        const resumeTimeoutMs =
          remCallerResume !== undefined
            ? Math.max(1, remCallerResume)
            : remReadinessResume < this.deps.answerTimeoutMs
              ? Math.max(1, remReadinessResume)
              : undefined;

        const applyAc = new AbortController();
        let deadlineExpired = false;
        const forwardAbort = () => applyAc.abort();
        let abortListenerAdded = false;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

        const checkPostResumeBoundary = (
          stage: 'resume' | 'apply',
          op: OperationView,
        ): ActionError | null => {
          const detail: Record<string, unknown> = {
            ...makeLifecycleDetail(ackTarget, stage, op.seq),
            resume_outcome: 'sent',
            apply_outcome: op.done ? op.state : 'unknown',
          };
          if (this.deps.isClosed()) {
            return new ActionError(
              'closed',
              'the client was closed before start completed',
              'unknown',
              [],
              detail,
              op,
            );
          }
          if (signal?.aborted) {
            return new ActionError(
              'aborted',
              'start was aborted before completion',
              'unknown',
              [],
              detail,
              op,
            );
          }
          if (deadlineExpired || Date.now() >= readinessDeadline!) {
            return this.deps.actions.record(
              new ActionError(
                'timeout',
                stage === 'resume'
                  ? 'start timed out after resuming Step-0 staging'
                  : 'start timed out after Step-0 parameters applied',
                'unknown',
                [],
                detail,
                op,
              ),
            );
          }
          return null;
        };

        const resumePreSendGate = (): ActionError | null => {
          const res = this.evaluateFreshStart(
            ackTarget,
            linkEpochAtStart,
            readinessDeadline,
            'resume-send',
            {
              signal,
              stage: 'resume',
              stagedSeq: queued.seq,
              allowPrePausedTransition: false,
            },
          );
          if (res.kind === 'pass') return null;
          if (res.kind === 'fail') {
            return new ActionError(res.code, res.message, 'refused', [], {
              ...makeLifecycleDetail(ackTarget, 'resume', queued.seq),
              ...(res.extraDetail ?? {}),
            });
          }
          return new ActionError(
            'not-ready',
            `Step-0 auto-resume invalidated (${res.reason})`,
            'refused',
            [],
            makeLifecycleDetail(ackTarget, 'resume', queued.seq),
          );
        };

        let failStage: 'resume' | 'apply' = 'resume';
        let postBoundaryErr: ActionError | null;
        try {
          // Register applied watcher BEFORE sending Resume, with a linked AbortController and a single
          // absolute wall-clock deadline timer inside `try` so synchronous throws, refused Resume,
          // abort, or deadline expiry clean up immediately with ZERO leaked listeners/timers.
          if (signal) {
            if (signal.aborted) {
              applyAc.abort();
            } else {
              signal.addEventListener('abort', forwardAbort, { once: true });
              abortListenerAdded = true;
            }
          }
          const appliedPromise = queued.applied({
            allowPausedWait: true,
            signal: applyAc.signal,
            ...(resumeTimeoutMs !== undefined ? { timeoutMs: resumeTimeoutMs } : {}),
          });
          appliedPromise.catch(() => undefined);

          // Enforce the single absolute readiness deadline directly across Resume + apply:
          // `waitFrontApplied` uses a wall-clock timer only when `ON_SETTLED` is present (and falls
          // back to `WriteTracker`'s virtual-time watchdog otherwise, which suspends while paused
          // and scales/resets on speed/simMs), and `resumeTimeoutMs` may be omitted when
          // `remReadinessResume >= answerTimeoutMs`.
          deadlineTimer = setTimeout(
            () => {
              deadlineExpired = true;
              applyAc.abort();
            },
            Math.min(Math.max(1, remReadinessResume), TIMER_MAX_MS),
          );
          (deadlineTimer as { unref?: () => void }).unref?.();

          try {
            await withAbortSignal(
              this.deps.actions.resume(
                guardedTimeOptions(
                  {
                    target: ackTarget,
                    ...(signal !== undefined ? { signal } : {}),
                    ...(resumeTimeoutMs !== undefined ? { timeoutMs: resumeTimeoutMs } : {}),
                  },
                  resumePreSendGate,
                ),
              ),
              signal,
            );
          } catch (err) {
            // Clean up applied watcher immediately when Resume failed or was refused before sending.
            applyAc.abort();
            throw err;
          }
          failStage = 'apply';
          postBoundaryErr = checkPostResumeBoundary(
            'resume',
            readLatestOperation(queued, ackTarget.run_id),
          );
          if (postBoundaryErr) {
            applyAc.abort();
          } else {
            const appliedOp = await appliedPromise;
            postBoundaryErr = checkPostResumeBoundary('apply', appliedOp);
          }
        } catch (err) {
          const ae = actionError(err, ackTarget.run_id);
          const latestOp = ae.operation ?? readLatestOperation(queued, ackTarget.run_id);
          const closed = this.deps.isClosed() || ae.code === 'closed';
          const callerAborted =
            !closed && (signal?.aborted === true || (ae.code === 'aborted' && !deadlineExpired));
          const applyTimedOut =
            !closed &&
            !callerAborted &&
            failStage === 'apply' &&
            deadlineExpired &&
            ae.code === 'aborted';
          const code = closed
            ? 'closed'
            : callerAborted
              ? 'aborted'
              : applyTimedOut
                ? 'timeout'
                : ae.code;
          const message = closed
            ? 'the client was closed before start completed'
            : callerAborted
              ? 'start was aborted before completion'
              : applyTimedOut
                ? 'start timed out waiting for Step-0 parameters to apply'
                : ae.message;
          const detail: Record<string, unknown> = {
            ...makeLifecycleDetail(ackTarget, failStage, latestOp.seq),
            resume_outcome: failStage === 'resume' ? ae.outcome : 'sent',
            apply_outcome: latestOp.done
              ? latestOp.state
              : failStage === 'apply'
                ? code
                : 'unknown',
          };
          const wrapped = new ActionError(code, message, 'unknown', ae.findings, detail, latestOp);
          throw closed || callerAborted ? wrapped : this.deps.actions.record(wrapped);
        } finally {
          if (deadlineTimer !== undefined) {
            clearTimeout(deadlineTimer);
          }
          applyAc.abort();
          if (signal && abortListenerAdded) {
            try {
              signal.removeEventListener('abort', forwardAbort);
            } catch {
              // Ignore removeEventListener errors during cleanup.
            }
          }
        }
        if (postBoundaryErr) {
          throw postBoundaryErr;
        }
      }
    }

    // 9. Unified fresh-start readiness completion + final pre-return re-evaluation (catches synchronous
    //    subscriber WS disconnect/close/stop during notification).
    if (waitUntil === 'ready') {
      const readyPhase: FreshStartPhase = keepPaused ? 'paused-ready' : 'normal-ready';
      const waitStage = keepPaused ? 'wait-paused' : 'ready';
      await this.waitFreshStart(ackTarget, linkEpochAtStart, readinessDeadline!, readyPhase, {
        signal,
        stage: waitStage,
        allowPrePausedTransition: keepPaused && !hasParams,
        ...(handle.staged_operation ? { stagedOperation: handle.staged_operation } : {}),
        terminalState: acceptedSnap.terminalState,
        terminalResult: acceptedSnap.terminalResult,
      });
      const curSession = this.assertFreshStartPass(
        ackTarget,
        linkEpochAtStart,
        readinessDeadline,
        readyPhase,
        {
          signal,
          stage: 'complete',
          ...(handle.staged_operation ? { stagedOperation: handle.staged_operation } : {}),
        },
      );
      handle.absorbSnapshot(extractSessionSnapshot(ackTarget.instance, curSession));
    }

    return handle;
  }

  private waitForStartRegistration(
    pending: PendingStartObservation,
    ack: RunTarget,
    signal: AbortSignalLike | undefined,
    deadline: number | undefined,
    registerNotify: (cb: () => void) => void,
  ): Promise<ObservedRunSnapshot> {
    // Immediate check: was ack already observed before Ack returned (even if A finished and B replaced it)?
    const checkImmediate = (): ObservedRunSnapshot | ActionError | null => {
      if (pending.matchedObserved && sameRunTarget(pending.matchedObserved.target, ack)) {
        return pending.matchedObserved;
      }
      if (pending.firstObserved && sameRunTarget(pending.firstObserved.target, ack)) {
        pending.matchedObserved = pending.firstObserved;
        return pending.firstObserved;
      }
      const curTarget = this.deps.low.session.currentTarget();
      const curSession = this.deps.low.session.session.get();
      if (sameRunTarget(curTarget, ack) && curSession) {
        const snap = extractSessionSnapshot(ack.instance, curSession);
        pending.matchedObserved = snap;
        return snap;
      }
      if (this.deps.isClosed()) {
        return new ActionError(
          'closed',
          'the client was closed before the started run was observed on WebSocket',
          'unknown',
          [],
          makeLifecycleDetail(ack, 'accept'),
        );
      }
      if (signal?.aborted) {
        return new ActionError(
          'aborted',
          'start was aborted before the started run was observed on WebSocket',
          'unknown',
          [],
          makeLifecycleDetail(ack, 'accept'),
        );
      }
      const link = linkOf(this.deps.snapshot());
      if (link === 'rejected' || link === 'incompatible') {
        return new ActionError(
          link,
          linkProblem(this.deps.snapshot())?.message ?? link,
          'unknown',
          [],
          makeLifecycleDetail(ack, 'accept'),
        );
      }
      // If WS already switched to a different instance or a different run after baseline WITHOUT ever observing ack,
      // never succeed A using B's evidence!
      if (pending.sawDifferentInstance) {
        return new ActionError(
          'session-changed',
          `server instance changed before started run '${ack.run_id}' was observed`,
          'unknown',
          [],
          makeLifecycleDetail(ack, 'accept'),
        );
      }
      if (pending.firstObserved !== null && !sameRunTarget(pending.firstObserved.target, ack)) {
        return new ActionError(
          'session-changed',
          `another run ('${pending.firstObserved.target.run_id}') was observed instead of started run '${ack.run_id}'`,
          'unknown',
          [],
          makeLifecycleDetail(ack, 'accept'),
        );
      }
      if (pending.sawOtherTargetAfterBaseline) {
        return new ActionError(
          'session-changed',
          `another run was observed instead of started run '${ack.run_id}'`,
          'unknown',
          [],
          makeLifecycleDetail(ack, 'accept'),
        );
      }
      return null;
    };

    const immediate = checkImmediate();
    if (immediate instanceof ActionError) {
      return Promise.reject(this.deps.actions.record(immediate));
    }
    if (immediate !== null) {
      return Promise.resolve(immediate);
    }

    const budgetMs = deadline !== undefined ? deadline - Date.now() : this.deps.answerTimeoutMs;
    if (budgetMs <= 0) {
      return Promise.reject(
        this.deps.actions.record(
          new ActionError(
            'timeout',
            `started run '${ack.run_id}' was not observed on WebSocket in time`,
            'unknown',
            [],
            makeLifecycleDetail(ack, 'accept'),
          ),
        ),
      );
    }

    return new Promise<ObservedRunSnapshot>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unregisterClose: (() => void) | undefined;
      const cleanups: (() => void)[] = [];
      const closeHook = this.deps.makeCloseHook(
        'the client was closed before the started run was observed on WebSocket',
        'unknown',
      );

      const finish = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        timer = undefined;
        unregisterClose?.();
        unregisterClose = undefined;
        for (const off of cleanups) off();
        cleanups.length = 0;
        if (signal) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // Ignore removeEventListener errors during cleanup.
          }
        }
        done();
      };

      const onAbort = () =>
        finish(() =>
          reject(
            new ActionError(
              'aborted',
              'start was aborted before the started run was observed on WebSocket',
              'unknown',
              [],
              makeLifecycleDetail(ack, 'accept'),
            ),
          ),
        );

      const evaluate = () => {
        if (settled) return;
        const result = checkImmediate();
        if (result instanceof ActionError) {
          finish(() => reject(this.deps.actions.record(result)));
        } else if (result !== null) {
          finish(() => resolve(result));
        }
      };

      registerNotify(evaluate);
      cleanups.push(
        this.deps.status.subscribe(evaluate),
        this.deps.low.session.session.subscribe(evaluate),
        this.deps.low.session.rejected.subscribe(evaluate),
        this.deps.low.session.incompatible.subscribe(evaluate),
      );
      unregisterClose = closeHook.register(() =>
        finish(() =>
          reject(
            new ActionError(
              'closed',
              'the client was closed before the started run was observed on WebSocket',
              'unknown',
              [],
              makeLifecycleDetail(ack, 'accept'),
            ),
          ),
        ),
      );
      signal?.addEventListener('abort', onAbort, { once: true });
      evaluate();
      if (!settled) {
        timer = setTimeout(
          () =>
            finish(() =>
              reject(
                this.deps.actions.record(
                  new ActionError(
                    'timeout',
                    `started run '${ack.run_id}' was not observed on WebSocket within ${budgetMs / 1000} s`,
                    'unknown',
                    [],
                    makeLifecycleDetail(ack, 'accept'),
                  ),
                ),
              ),
            ),
          Math.min(budgetMs, TIMER_MAX_MS),
        );
        (timer as { unref?: () => void }).unref?.();
      }
    });
  }

  private resolveFrontPeerTarget(
    rawOptions: unknown,
    opName: 'startPeer' | 'stopPeer',
  ):
    | { readonly handle: RunHandle; readonly forwarded: Record<string, unknown> | undefined }
    | ActionError {
    if (this.deps.isClosed()) {
      return new ActionError('closed', `client is closed: cannot ${opName}`, 'refused');
    }
    if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
      return new ActionError('invalid-argument', `${opName} options must be an object`, 'refused');
    }
    const snap = this.deps.snapshot();
    const link = linkOf(snap);
    if (link === 'rejected' || link === 'incompatible') {
      const why = linkProblem(snap);
      return new ActionError(link, why?.message ?? link, 'refused');
    }
    if (link !== 'online') {
      const why = linkProblem(snap);
      return new ActionError('offline', why?.message ?? 'offline', 'refused');
    }
    if (rawOptions === undefined) {
      const active = this.current();
      if (!active) {
        return new ActionError('not-running', 'no active run to control a peer', 'refused');
      }
      return { handle: active, forwarded: undefined };
    }
    const { target, ...rest } = rawOptions;
    const forwarded = Object.keys(rest).length > 0 ? rest : undefined;
    if (target === undefined) {
      const active = this.current();
      if (!active) {
        return new ActionError('not-running', 'no active run to control a peer', 'refused');
      }
      return { handle: active, forwarded };
    }
    if (target === null) {
      return new ActionError('not-running', 'no active run target was provided', 'refused');
    }
    try {
      const validated = validateTargetArg(target);
      return { handle: this.attach(validated), forwarded };
    } catch (err) {
      return actionError(err);
    }
  }

  asFrontRun(): FrontRun {
    return {
      start: (intent, options) => this.start(intent, options),
      current: () => this.current(),
      attach: (target) => this.attach(target),
      stop: (options) => this.deps.actions.stop(options),
      forceStop: (options) => this.deps.actions.forceStop(options),
      startPeer: (peer, options?: FrontPeerStartOptions) => {
        const resolved = this.resolveFrontPeerTarget(options, 'startPeer');
        if (resolved instanceof ActionError) return Promise.reject(resolved);
        return resolved.handle.startPeer(peer, resolved.forwarded as PeerStartOptions | undefined);
      },
      stopPeer: (peer, options?: FrontPeerStopOptions) => {
        const resolved = this.resolveFrontPeerTarget(options, 'stopPeer');
        if (resolved instanceof ActionError) return Promise.reject(resolved);
        return resolved.handle.stopPeer(peer, resolved.forwarded as PeerStopOptions | undefined);
      },
    };
  }
}
