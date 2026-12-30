import type { AbortSignalLike } from './front-types';
import { onItsWay, simMsOf, standsAt } from './front-compose';
import {
  HttpError,
  HttpRequest,
  HttpTransport,
  attachRequestHooks,
  errorMessage,
  preSendErrorOf,
} from './http';
import { isHolding, isRunActive, type SessionView } from './session-state';
import type { ErrorSink } from './values';
import { QUEUED_ON_SETTLED_SYMBOL } from './variable-binding-types';
import {
  DEFAULT_TIMEOUT_MS,
  ENQUEUE_CLOCK,
  EnqueueClock,
  Fields,
  GET_LAST_OPERATION,
  GET_SETTLED,
  InternalQueuedOperation,
  ON_SETTLED,
  OperationPeer,
  OperationView,
  PARTIAL_QUEUED_TRACKER,
  PartialQueuedTracker,
  QueuedOperation,
  REQUIRE_ALL_QUEUED,
  REQUESTED_AT_MS,
  TIMER_MAX_MS,
  WRITE_TIMEOUT_MS,
  VariablesState,
  WriteClockSource,
  WriteError,
  WriteOptions,
  WriteTargetRef,
  WriteWaitOptions,
  isObject,
  readWriteDispatchHook,
  readWriteSendGate,
  runIdOf,
} from './variables-types';
import {
  capturePeerTargets,
  failedWriteError,
  readOperation,
  validateWriteOptions,
  validateWriteTargetsMap,
  validateWriteWaitOptions,
} from './variables-wire';
import {
  classifyHttpWriteFailure,
  extractOperationFromDetail,
  isSettledPeerState,
  normalizeOperationDetail,
} from './write-outcome';

/** Maximum number of same-`L` pre-arrived operations cached while HTTP writes remain in flight. */
const MAX_PRE_ARRIVED_OPS = 512;

/**
 * The operations part of a summary: the list, the boundary (`operations_from_seq`), and whether the
 * server could not keep all unsettled operations.
 */
export interface ListedOperations {
  operations: readonly OperationView[];
  fromSeq: number;
  openOmitted: boolean;
}

/** Stage 1+2 request waiting for `POST api/write` to answer. */
interface HttpInFlight {
  session: string;
  epoch: number;
  linkEpoch: number;
  targetPeers: readonly string[];
  requestedAtMs: number | null;
  simMsAtEnqueue: number | null;
  defaultTimeoutMs: number;
  signal: AbortSignalLike | undefined;
  dispatched: boolean;
  summary?: ListedOperations;
  resolve: (queued: InternalQueuedOperation) => void;
  reject: (error: WriteError) => void;
}

export type WatchdogMode = 'armed-unhealthy' | 'suspended' | 'armed-due' | 'liveness';

/** One `queued.applied()` waiter driven by the four-mode clock-aware watchdog. */
interface WatchdogWaiter {
  tracker: QueuedTracker;
  timeoutMs: number;
  signal: AbortSignalLike | undefined;
  onAbort: (() => void) | null;
  mode: WatchdogMode | null;
  modeEnteredAtMs: number;
  /** Cumulative wall-clock ms spent in `armed-unhealthy`; never reset across flapping or resync. */
  unhealthyElapsedMs: number;
  /** Normalized fraction [0, 1] of active `armed-due` budget consumed; never reset on `simMs` progress. */
  dueUsed: number;
  /** Active `armed-due` budget (ms) during the previous segment, for fractional consumption across speed changes. */
  lastDueBudgetMs: number;
  /** Normalized fraction [0, 1] of active `liveness` budget consumed since last strict `simMs` progress. */
  livenessUsed: number;
  /** Active `liveness` budget (ms) during the previous segment, for fractional consumption across speed changes. */
  lastLivenessBudgetMs: number;
  /** Highest `simMs` observed so far; strict increase (`simMs > maxSimMsSeen`) resets `livenessUsed` to 0. */
  maxSimMsSeen: number | null;
  /** First `simMs` observed for an immediate write whose anchor `simMs` was initially null. */
  firstObservedSimMs: number | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  resolve: (operation: OperationView) => void;
  reject: (error: WriteError) => void;
}

/**
 * Plain state tracker for a queued operation `(session, seq)`. Holds no Promise of its own until `applied()` is
 * called, so settling before `applied()` (or never calling `applied()`) never causes an unhandled rejection.
 */
interface QueuedTracker {
  session: string;
  epoch: number;
  linkEpoch: number;
  seq: number;
  targetPeers: readonly string[];
  requestedAtMs: number | null;
  queuedHolding: boolean;
  enqueueClock: EnqueueClock | null;
  anchorSimMs: number | null;
  defaultTimeoutMs: number;
  lastOperation: OperationView | null;
  settled: OperationView | WriteError | null;
  waiters: Set<WatchdogWaiter>;
  doneListeners: Set<(outcome: OperationView | WriteError) => void>;
}

function snapshotEnqueueClock(session: SessionView | null): EnqueueClock | null {
  if (!session) return null;
  const ls = session.launcherState;
  return {
    paused: isHolding(session) || ls?.paused === true,
    timeEpoch: ls?.time_epoch ?? null,
    holding: ls?.holding === true,
    pausedAtNs: ls?.paused_at_ns ?? null,
  };
}

function lost(seq: number, summary: ListedOperations): WriteError | null {
  if (seq >= summary.fromSeq) return null;
  if (summary.operations.some((o) => o.seq === seq)) return null;
  return new WriteError(
    'no-answer',
    summary.openOmitted
      ? `the server does not keep track of the write (operation ${seq}) any more (it holds too many open ` +
          'operations): its result may not come; look at the values before writing again'
      : `the result of the write (operation ${seq}) was lost while the connection was down (it was settled ` +
          'meanwhile, and the server does not list it any more): look at the values before writing again',
  );
}

function simMsOfSession(session: SessionView | null): number | null {
  if (!session) return null;
  return isHolding(session) ? 0 : simMsOf(session);
}

function controllerTimeStepMs(session: SessionView | null): number {
  const direct = session?.check?.time_step_ms;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) {
    return direct;
  }
  return 10;
}

function peerStepMs(session: SessionView | null, peerName: string, timeStepMs: number): number {
  const check = session?.check;
  const participant = check?.participants.find((p) => p.name === peerName);
  if (
    participant &&
    typeof participant.step_ms === 'number' &&
    Number.isFinite(participant.step_ms) &&
    participant.step_ms > 0
  ) {
    return participant.step_ms;
  }
  const reported =
    participant && isObject(participant.raw) && isObject(participant.raw['reported'])
      ? participant.raw['reported']
      : null;
  const stepNs = reported?.['step_ns'];
  if (typeof stepNs === 'number' && Number.isFinite(stepNs) && stepNs > 0) {
    return Math.max(1, Math.ceil(stepNs / 1_000_000));
  }
  return timeStepMs;
}

function peerStateRank(state: string | undefined): number {
  if (!state) return 0;
  if (isSettledPeerState(state)) return 4;
  if (state === 'disconnected') return 3;
  if (state === 'queued') return 2;
  if (state === 'sent') return 1;
  return 0;
}

/**
 * Monotonically merges two views of the same `(run_id, seq)` operation without rewinding `done: true`
 * to `done: false`, rewinding a settled/more-progressed peer state to an earlier state, or dropping
 * known peer entries. Derives top-level `done`/`state` from merged `peers` to match server
 * `merge_operation` (`variables_ops.py`) and prefers `preferred` (WebSocket) on ties.
 */
export function mergeOperationView(
  preferred: OperationView | undefined | null,
  fallback: OperationView | undefined | null,
): OperationView | null {
  if (!preferred) return fallback ?? null;
  if (!fallback) return preferred;
  const peers: Record<string, OperationPeer> = {};
  const names = new Set([...Object.keys(fallback.peers), ...Object.keys(preferred.peers)]);
  for (const name of names) {
    const a = preferred.peers[name];
    const b = fallback.peers[name];
    if (!a) {
      peers[name] = b!;
    } else if (!b) {
      peers[name] = a;
    } else {
      peers[name] = peerStateRank(a.state) >= peerStateRank(b.state) ? a : b;
    }
  }
  const peerStates = Object.values(peers).map((p) => p.state);
  const allPeersSettled = peerStates.length > 0 && peerStates.every(isSettledPeerState);
  const done = preferred.done || fallback.done || allPeersSettled;
  let state: string;
  if (done) {
    if (allPeersSettled) {
      const first = peerStates[0]!;
      state = peerStates.every((s) => s === first) ? first : 'mixed';
    } else {
      state = preferred.done ? preferred.state : fallback.state;
    }
  } else if (peerStates.length > 0) {
    state = peerStates.includes('sent') ? 'sent' : 'queued';
  } else {
    state =
      peerStateRank(preferred.state) >= peerStateRank(fallback.state)
        ? preferred.state
        : fallback.state;
  }
  return {
    run_id: preferred.run_id,
    seq: preferred.seq,
    state,
    done,
    peers,
  };
}

export interface WriteTrackerHost {
  http: HttpTransport;
  onError: ErrorSink;
  clock: WriteClockSource | undefined;
  getState: () => VariablesState;
  getOperations: () => readonly OperationView[];
  getInstanceId: () => string | null;
  getEpoch: () => number;
  getLastValuesSimMs: () => number | null;
  getLinkEpoch?: () => number;
  subscribeLinkEpoch?: (listener: () => void) => () => void;
}

/**
 * Tracks in-flight `POST api/write` requests and queued operations, driving generation-L correlation,
 * immediate WS-disconnect `'unknown'` termination, and the low-level four-mode virtual-time-aware
 * watchdog for `queued.applied()` waiters.
 */
export class WriteTracker {
  private readonly inFlight = new Set<HttpInFlight>();
  private readonly trackers = new Set<QueuedTracker>();
  private readonly preArrivedOps = new Map<number, OperationView>();
  private preArrivedKey: string | null = null;
  private lastLinkEpoch: number;

  constructor(private readonly host: WriteTrackerHost) {
    this.lastLinkEpoch = this.currentLinkEpoch();
    if (host.subscribeLinkEpoch) {
      host.subscribeLinkEpoch(() => this.onLinkEpochChange());
    }
  }

  private currentLinkEpoch(): number {
    return this.host.getLinkEpoch ? this.host.getLinkEpoch() : 0;
  }

  private currentPreArrivedKey(): string | null {
    const runId = this.host.getState().run_id;
    if (runId === null) return null;
    return `${this.currentLinkEpoch()}:${this.host.getEpoch()}:${runId}`;
  }

  private clearPreArrivedOps(): void {
    this.preArrivedOps.clear();
    this.preArrivedKey = null;
  }

  private knownOperationFor(tracker: QueuedTracker): OperationView {
    return (
      tracker.lastOperation ??
      this.findOperation(tracker.session, tracker.seq) ?? {
        run_id: tracker.session,
        seq: tracker.seq,
        state: 'unknown',
        done: false,
        peers: {},
      }
    );
  }

  /**
   * Called whenever `connection.epoch` (`L`) advances (WS close after `handlers.close` flushes
   * same-`L` trailing frames, or reconnect attempt). Clears `L`-scoped pre-arrived operations and
   * immediately settles all unsettled pre-change `inFlight` and `trackers` to one-way terminal
   * `'no-answer'` (`code: 'disconnected'`), preserving known `OperationView`.
   */
  private onLinkEpochChange(): void {
    const nextL = this.currentLinkEpoch();
    if (nextL === this.lastLinkEpoch) return;
    this.lastLinkEpoch = nextL;
    this.clearPreArrivedOps();
    for (const flight of [...this.inFlight]) {
      if (flight.linkEpoch === nextL) continue;
      this.inFlight.delete(flight);
      flight.reject(
        flight.dispatched
          ? new WriteError(
              'no-answer',
              'the WebSocket connection dropped before the answer to the write came: look at the values before writing again',
              'disconnected',
            )
          : new WriteError(
              'refused',
              'the WebSocket connection dropped before the write was sent',
              'disconnected',
            ),
      );
    }
    for (const tracker of [...this.trackers]) {
      if (tracker.linkEpoch === nextL) continue;
      const knownOp = this.knownOperationFor(tracker);
      this.settleTracker(
        tracker,
        new WriteError(
          'no-answer',
          `the WebSocket connection dropped before the result of the write (operation ${tracker.seq}) came: look at the values before writing again`,
          'disconnected',
          knownOp,
        ),
      );
    }
  }

  /** The client was closed: fail the pending writes (including those waiting for the HTTP answer). */
  dispose(): void {
    this.clearPreArrivedOps();
    for (const flight of [...this.inFlight]) {
      this.inFlight.delete(flight);
      flight.reject(
        flight.dispatched
          ? new WriteError('closed', 'the client was closed before the result came')
          : new WriteError('refused', 'the client was closed before the write was sent', 'closed'),
      );
    }
    for (const tracker of [...this.trackers]) {
      const knownOp = this.knownOperationFor(tracker);
      this.settleTracker(
        tracker,
        new WriteError('closed', 'the client was closed before the result came', null, knownOp),
      );
    }
  }

  /** Fails pending writes belonging to a run that has ended or been replaced. */
  failForRunSwitch(session: string | null, force: boolean): void {
    this.clearPreArrivedOps();
    for (const flight of [...this.inFlight]) {
      if (force || flight.session !== session) {
        this.inFlight.delete(flight);
        flight.reject(
          flight.dispatched
            ? new WriteError(
                'no-answer',
                `the run ${flight.session} is over (another one has started): the result of the write did not come`,
              )
            : new WriteError(
                'refused',
                `the run ${flight.session} is over (another one has started): the write was not sent`,
              ),
        );
      }
    }
    for (const tracker of [...this.trackers]) {
      if (force || tracker.session !== session) {
        const knownOp = this.knownOperationFor(tracker);
        this.settleTracker(
          tracker,
          new WriteError(
            'no-answer',
            `the run ${tracker.session} is over (another one has started): the result of the write ` +
              `(operation ${tracker.seq}) did not come`,
            null,
            knownOp,
          ),
        );
      }
    }
  }

  /**
   * With a same-`L` summary (e.g. server-initiated `resync` on the same open socket), settles as
   * "no answer came" (lost) any same-`L` tracker that the server stopped tracking. Pre-disconnect
   * flights/trackers are already settled on `L` change and are never revived or touched across reconnects.
   */
  forgetLost(session: string, summary: ListedOperations): void {
    const currentL = this.currentLinkEpoch();
    for (const flight of [...this.inFlight]) {
      if (flight.session === session && flight.linkEpoch === currentL) {
        flight.summary = summary;
      }
    }
    for (const tracker of [...this.trackers]) {
      if (tracker.session !== session || tracker.linkEpoch !== currentL) continue;
      const error = lost(tracker.seq, summary);
      if (error) {
        const knownOp = this.knownOperationFor(tracker);
        this.settleTracker(tracker, new WriteError(error.kind, error.message, error.code, knownOp));
      }
    }
  }

  /** Updates active same-`L` trackers from the latest operation list and records same-`L` pre-arrived ops while `inFlight > 0`. */
  reconcileOperations(operations: readonly OperationView[], fresh: readonly OperationView[]): void {
    const currentL = this.currentLinkEpoch();
    if (this.inFlight.size > 0 && fresh.length > 0) {
      const key = this.currentPreArrivedKey();
      if (key !== null) {
        if (this.preArrivedKey !== key) {
          this.preArrivedOps.clear();
          this.preArrivedKey = key;
        }
        const activeSession = this.host.getState().run_id;
        for (const op of fresh) {
          if (op.run_id !== activeSession) continue;
          const existing = this.preArrivedOps.get(op.seq);
          if (existing?.done) continue;
          const merged = mergeOperationView(op, existing) ?? op;
          if (existing !== undefined) {
            this.preArrivedOps.delete(op.seq);
          }
          this.preArrivedOps.set(op.seq, merged);
          while (this.preArrivedOps.size > MAX_PRE_ARRIVED_OPS) {
            const oldest = this.preArrivedOps.keys().next().value;
            if (oldest === undefined) break;
            this.preArrivedOps.delete(oldest);
          }
        }
      }
    }
    for (const tracker of [...this.trackers]) {
      if (tracker.linkEpoch !== currentL) continue;
      let latest: OperationView | undefined;
      for (let i = fresh.length - 1; i >= 0; i--) {
        const candidate = fresh[i];
        if (candidate && candidate.seq === tracker.seq && candidate.run_id === tracker.session) {
          latest = candidate;
          break;
        }
      }
      if (!latest) {
        latest = operations.find((o) => o.seq === tracker.seq && o.run_id === tracker.session);
      }
      if (latest) {
        const merged = mergeOperationView(latest, tracker.lastOperation);
        if (merged) {
          tracker.lastOperation = merged;
          if (merged.done) {
            this.settleTracker(tracker, merged);
          }
        }
      }
    }
    this.evaluateAllWaiters();
  }

  evaluateAllWaiters(): void {
    if (this.trackers.size === 0) return;
    for (const tracker of [...this.trackers]) {
      for (const waiter of [...tracker.waiters]) {
        this.evaluateWaiter(waiter);
      }
    }
  }

  enqueue(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
  ): Promise<QueuedOperation> {
    return this.enqueueInternal(writes, options);
  }

  /**
   * Internal path for `VariableBinder`: invokes `onQueuedSync(seq, queued)` synchronously when the HTTP 200 answer
   * arrives so unified binder state (`writeStatus`, per-key scheduling, and passive `ON_SETTLED` subscription) updates
   * in the same turn without forcing a `queued.applied()` watchdog.
   */
  enqueueWithSyncHook(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
    onQueuedSync?: (seq: number, queued: InternalQueuedOperation) => void,
    httpTimeoutMs?: number,
  ): Promise<InternalQueuedOperation> {
    return this.enqueueInternal(writes, options, onQueuedSync, httpTimeoutMs);
  }

  write(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
  ): Promise<OperationView> {
    return this.enqueue(writes, options).then((queued) =>
      queued.applied({
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      }),
    );
  }

  private findOperation(session: string, seq: number): OperationView | undefined {
    return this.host.getOperations().find((o) => o.seq === seq && o.run_id === session);
  }

  private settleTracker(tracker: QueuedTracker, outcome: OperationView | WriteError): void {
    if (tracker.settled !== null) return;
    tracker.settled = outcome;
    if (!(outcome instanceof WriteError)) {
      tracker.lastOperation = outcome;
    }
    this.trackers.delete(tracker);
    for (const listener of [...tracker.doneListeners]) {
      tracker.doneListeners.delete(listener);
      try {
        listener(outcome);
      } catch (error) {
        this.host.onError(error);
      }
    }
    for (const waiter of [...tracker.waiters]) {
      this.finishWaiter(waiter, outcome);
    }
  }

  private cleanupWaiter(waiter: WatchdogWaiter): void {
    clearTimeout(waiter.timer);
    waiter.timer = undefined;
    if (waiter.onAbort && waiter.signal) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.onAbort = null;
    }
    waiter.tracker.waiters.delete(waiter);
  }

  private finishWaiter(waiter: WatchdogWaiter, outcome: OperationView | WriteError): void {
    if (!waiter.tracker.waiters.has(waiter)) return;
    this.cleanupWaiter(waiter);
    if (outcome instanceof WriteError) {
      waiter.reject(outcome);
    } else if (outcome.state === 'applied') {
      waiter.resolve(outcome);
    } else {
      waiter.reject(failedWriteError(outcome));
    }
  }

  private currentSimMs(session: string): number | null {
    const sessionView = this.host.clock?.session.get() ?? null;
    const fromSession =
      sessionView && sessionView.id === session ? simMsOfSession(sessionView) : null;
    const fromValues =
      this.host.getState().run_id === session ? this.host.getLastValuesSimMs() : null;
    if (fromSession !== null && fromValues !== null) return Math.max(fromSession, fromValues);
    return fromSession ?? fromValues;
  }

  private evaluateWaiter(waiter: WatchdogWaiter): void {
    const { tracker } = waiter;
    if (!tracker.waiters.has(waiter) || tracker.settled !== null) return;

    const now = Date.now();
    const dt = Math.max(0, now - waiter.modeEnteredAtMs);
    waiter.modeEnteredAtMs = now;

    if (dt > 0) {
      if (waiter.mode === 'armed-unhealthy') {
        waiter.unhealthyElapsedMs += dt;
      } else if (waiter.mode === 'armed-due' && waiter.lastDueBudgetMs > 0) {
        waiter.dueUsed = Math.min(1, waiter.dueUsed + dt / waiter.lastDueBudgetMs);
      } else if (waiter.mode === 'liveness' && waiter.lastLivenessBudgetMs > 0) {
        waiter.livenessUsed = Math.min(1, waiter.livenessUsed + dt / waiter.lastLivenessBudgetMs);
      }
    }

    const sessionView = this.host.clock?.session.get() ?? null;
    const varsState = this.host.getState();
    const simMs = this.currentSimMs(tracker.session);
    if (simMs !== null) {
      if (waiter.firstObservedSimMs === null) waiter.firstObservedSimMs = simMs;
      if (waiter.maxSimMsSeen === null) {
        waiter.maxSimMsSeen = simMs;
      } else if (simMs > waiter.maxSimMsSeen) {
        waiter.maxSimMsSeen = simMs;
        waiter.livenessUsed = 0;
      }
    }

    const lastOp =
      tracker.lastOperation ?? this.findOperation(tracker.session, tracker.seq) ?? null;
    if (lastOp) tracker.lastOperation = lastOp;
    const incompletePeers =
      tracker.targetPeers.length > 0
        ? tracker.targetPeers.filter((p) => !isSettledPeerState(lastOp?.peers[p]?.state))
        : [];

    const timeStepMs = controllerTimeStepMs(sessionView);
    let targetStepMs = timeStepMs;
    let dueSimMs: number | null = null;
    const anchorSimMs = tracker.anchorSimMs ?? waiter.firstObservedSimMs;
    const hasAnchor =
      tracker.requestedAtMs !== null || tracker.queuedHolding || anchorSimMs !== null;
    const duePeers = incompletePeers.length > 0 ? incompletePeers : tracker.targetPeers;
    for (const peerName of duePeers) {
      const stepMs = peerStepMs(sessionView, peerName, timeStepMs);
      if (incompletePeers.length === 0 || incompletePeers.includes(peerName)) {
        if (stepMs > targetStepMs) targetStepMs = stepMs;
      }
      if (hasAnchor) {
        const earliestStep = tracker.queuedHolding
          ? 0
          : anchorSimMs !== null
            ? (Math.floor(anchorSimMs / stepMs) + 1) * stepMs
            : 0;
        const atStep =
          tracker.requestedAtMs !== null ? Math.ceil(tracker.requestedAtMs / stepMs) * stepMs : 0;
        const dueStart = Math.max(atStep, earliestStep);
        const duePass = dueStart + Math.max(stepMs, timeStepMs);
        if (dueSimMs === null || duePass > dueSimMs) {
          dueSimMs = duePass;
        }
      }
    }

    let nextMode: WatchdogMode;
    if (!this.host.clock) {
      nextMode = 'liveness';
    } else {
      const allIncompleteConnected = incompletePeers.every((peerName) => {
        const vp = varsState.peers.find((p) => p.name === peerName);
        if (!vp || !vp.connected) return false;
        if (lastOp?.peers[peerName]?.state === 'disconnected') return false;
        const sp = sessionView?.participants.find((p) => p.name === peerName);
        if (
          sp &&
          (sp.state === 'ended' ||
            sp.state === 'failed' ||
            sp.state === 'killed' ||
            sp.state === 'not_started' ||
            (sp.controlLink !== null && sp.controlLink.state !== 'connected'))
        ) {
          return false;
        }
        return true;
      });
      const healthy =
        this.host.clock.connection.get() === 'open' &&
        this.host.clock.ready.get() === true &&
        !this.host.clock.rejected.get() &&
        this.host.clock.incompatible.get() === null &&
        sessionView !== null &&
        sessionView.id === tracker.session &&
        isRunActive(sessionView) &&
        sessionView.result === null &&
        sessionView.launcher.silentSeconds === null &&
        varsState.run_id === tracker.session &&
        varsState.status === 'ready' &&
        allIncompleteConnected;

      if (!healthy) {
        nextMode = 'armed-unhealthy';
      } else if (
        (isHolding(sessionView) || standsAt(sessionView) !== null) &&
        !onItsWay(sessionView)
      ) {
        nextMode = 'suspended';
      } else if (dueSimMs !== null && simMs !== null && simMs >= dueSimMs) {
        nextMode = 'armed-due';
      } else {
        nextMode = 'liveness';
      }
    }

    clearTimeout(waiter.timer);
    waiter.timer = undefined;
    waiter.mode = nextMode;

    if (nextMode === 'suspended') {
      return;
    }

    const rawSpeed = sessionView?.launcherState?.speed ?? sessionView?.speed ?? null;
    const effectiveMs =
      typeof rawSpeed === 'number' && Number.isFinite(rawSpeed) && rawSpeed > 0 && rawSpeed < 1
        ? Math.min(
            TIMER_MAX_MS,
            Math.max(waiter.timeoutMs, Math.ceil((targetStepMs / rawSpeed) * 2) + 2000),
          )
        : waiter.timeoutMs;

    let rawRemainingMs: number;
    if (nextMode === 'armed-unhealthy') {
      rawRemainingMs = waiter.timeoutMs - waiter.unhealthyElapsedMs;
    } else if (nextMode === 'armed-due') {
      waiter.lastDueBudgetMs = effectiveMs;
      rawRemainingMs = (1 - waiter.dueUsed) * effectiveMs;
    } else {
      waiter.lastLivenessBudgetMs = effectiveMs;
      rawRemainingMs = (1 - waiter.livenessUsed) * effectiveMs;
    }
    const remainingMs =
      Math.abs(rawRemainingMs - Math.round(rawRemainingMs)) < 1e-6
        ? Math.round(rawRemainingMs)
        : rawRemainingMs;

    if (remainingMs <= 0) {
      const last =
        tracker.lastOperation ?? this.findOperation(tracker.session, tracker.seq) ?? null;
      const knownOp = last ?? this.knownOperationFor(tracker);
      this.finishWaiter(
        waiter,
        new WriteError(
          'no-answer',
          `no result of the write (operation ${tracker.seq}) came in ${waiter.timeoutMs / 1000} s` +
            (last
              ? `: it is ${last.state} (it is applied when the simulation reaches its step)`
              : ''),
          null,
          knownOp,
        ),
      );
      return;
    }

    const delayMs = Math.min(TIMER_MAX_MS, Math.max(1, Math.ceil(remainingMs)));
    waiter.timer = setTimeout(() => {
      this.evaluateWaiter(waiter);
    }, delayMs);
    (waiter.timer as { unref?: () => void }).unref?.();
  }

  private waitForApplied(
    tracker: QueuedTracker,
    options?: WriteWaitOptions,
  ): Promise<OperationView> {
    const bad = validateWriteWaitOptions(options);
    if (bad) return Promise.reject(bad);
    const askedTimeout = options?.timeoutMs;
    const timeoutMs = Math.min(
      askedTimeout !== undefined ? askedTimeout : tracker.defaultTimeoutMs,
      TIMER_MAX_MS,
    );
    const signal = options?.signal;
    if (signal?.aborted) {
      const last =
        (tracker.settled && !(tracker.settled instanceof WriteError) ? tracker.settled : null) ??
        this.knownOperationFor(tracker);
      return Promise.reject(
        new WriteError(
          'no-answer',
          `the wait for the write (operation ${tracker.seq}) was aborted: it may still take effect`,
          'aborted',
          last,
        ),
      );
    }
    if (tracker.settled !== null) {
      if (tracker.settled instanceof WriteError) return Promise.reject(tracker.settled);
      if (tracker.settled.state === 'applied') return Promise.resolve(tracker.settled);
      return Promise.reject(failedWriteError(tracker.settled));
    }
    return new Promise<OperationView>((resolve, reject) => {
      const initialSim = this.currentSimMs(tracker.session);
      const waiter: WatchdogWaiter = {
        tracker,
        timeoutMs,
        signal,
        onAbort: null,
        mode: null,
        modeEnteredAtMs: Date.now(),
        unhealthyElapsedMs: 0,
        dueUsed: 0,
        lastDueBudgetMs: timeoutMs,
        livenessUsed: 0,
        lastLivenessBudgetMs: timeoutMs,
        maxSimMsSeen: initialSim,
        firstObservedSimMs: initialSim,
        timer: undefined,
        resolve,
        reject,
      };
      if (signal) {
        const onAbort = () => {
          const last = this.knownOperationFor(tracker);
          this.finishWaiter(
            waiter,
            new WriteError(
              'no-answer',
              `the wait for the write (operation ${tracker.seq}) was aborted: it may still take effect`,
              'aborted',
              last,
            ),
          );
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      tracker.waiters.add(waiter);
      this.evaluateWaiter(waiter);
    });
  }

  private enqueueInternal(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
    onQueuedSync?: (seq: number, queued: InternalQueuedOperation) => void,
    httpTimeoutMs?: number,
  ): Promise<InternalQueuedOperation> {
    const bad = validateWriteOptions(options);
    if (bad) return Promise.reject(bad);
    if (options?.signal?.aborted) {
      return Promise.reject(
        new WriteError('refused', 'the write was aborted before it was sent', 'aborted'),
      );
    }
    const defaultTimeoutMs = Math.min(options?.timeoutMs ?? WRITE_TIMEOUT_MS, TIMER_MAX_MS);
    const session = this.host.getState().run_id;
    const instance = options?.instance ?? this.host.getInstanceId();
    const epoch = this.host.getEpoch();
    const linkEpoch = this.currentLinkEpoch();
    if (session === null || instance === null || instance === '') {
      return Promise.reject(
        new WriteError('refused', 'there is no run to write to', 'not-running'),
      );
    }
    const simMsAtEnqueue = this.currentSimMs(session);
    const targetPeers = isObject(writes) ? Object.keys(writes) : [];

    let wireTargets: Record<string, WriteTargetRef>;
    if (options?.targets !== undefined) {
      const validated = validateWriteTargetsMap(options.targets, targetPeers);
      if ('error' in validated) return Promise.reject(validated.error);
      wireTargets = validated.targets;
    } else {
      const captured = capturePeerTargets(this.host.getState().peers, targetPeers);
      if ('missingPeer' in captured) {
        return Promise.reject(
          new WriteError(
            'refused',
            `cannot write to peer '${captured.missingPeer}': missing target identity (incarnation/connection_id)`,
            'missing-target',
          ),
        );
      }
      wireTargets = captured.targets;
    }

    const body: Fields = { run_id: session, instance, writes, targets: wireTargets };
    if (options?.atMs !== undefined) body['at_ms'] = options.atMs;
    if (options?.late !== undefined) body['late'] = options.late;

    return new Promise<InternalQueuedOperation>((resolve, reject) => {
      const flight: HttpInFlight = {
        session,
        epoch,
        linkEpoch,
        targetPeers,
        requestedAtMs: options?.atMs ?? null,
        simMsAtEnqueue,
        defaultTimeoutMs,
        signal: options?.signal,
        dispatched: false,
        resolve,
        reject,
      };
      this.inFlight.add(flight);
      const sendGate = readWriteSendGate(options);
      const onDispatch = readWriteDispatchHook(options);
      const request: HttpRequest = attachRequestHooks(
        { method: 'POST', path: 'api/write', body },
        {
          beforeDispatch: () =>
            this.inFlight.has(flight) ? (sendGate?.() ?? null) : new HttpError(0, 'aborted', null),
          onDispatch: () => {
            flight.dispatched = true;
            onDispatch?.();
          },
        },
      );
      if (options?.keepalive !== undefined) request.keepalive = options.keepalive;
      if (options?.signal !== undefined) request.signal = options.signal as AbortSignal;
      if (httpTimeoutMs !== undefined) request.timeoutMs = httpTimeoutMs;
      try {
        this.host.http(request, (outcome) => {
          if (!this.inFlight.delete(flight)) return; // close(), disconnect, or run switch failed it first
          const expectedPreArrivedKey = `${flight.linkEpoch}:${flight.epoch}:${flight.session}`;
          const preArrivedSnapshot =
            this.preArrivedKey === expectedPreArrivedKey && this.preArrivedOps.size > 0
              ? new Map(this.preArrivedOps)
              : null;
          if (this.inFlight.size === 0) {
            this.clearPreArrivedOps();
          }
          if (!outcome.ok) {
            const error = outcome.error;
            const preSend = preSendErrorOf(error);
            if (preSend !== undefined) {
              const cause = preSend.error ?? preSend.cause ?? error;
              const code =
                preSend.code ??
                (typeof cause === 'object' && cause !== null && 'code' in cause
                  ? String((cause as { code: unknown }).code)
                  : 'closed');
              const message =
                code === 'aborted' && preSend.error === undefined
                  ? 'the write was aborted before it was sent'
                  : errorMessage(cause);
              reject(new WriteError('refused', message, code));
              return;
            }
            if (flight.signal?.aborted && error instanceof HttpError && error.status === 0) {
              reject(
                new WriteError(
                  'no-answer',
                  'the write was aborted while waiting for the server: it may have been taken; look at the operations and the values before writing again',
                  'aborted',
                ),
              );
              return;
            }
            if (error instanceof HttpError) {
              const code = error.problem?.code ?? null;
              const detail = error.problem?.detail;
              const rawMutated =
                error.problem?.mutated !== undefined
                  ? error.problem.mutated
                  : isObject(detail)
                    ? (detail['mutated'] as boolean | null | undefined)
                    : undefined;
              const kind = classifyHttpWriteFailure(error.status, code, rawMutated);
              const extracted =
                extractOperationFromDetail(detail, flight.session, error.problem?.state) ??
                (error.problem?.operation !== undefined
                  ? normalizeOperationDetail(
                      error.problem.operation,
                      flight.session,
                      error.problem.state,
                    )
                  : null);
              let partialOp: OperationView | null = extracted;
              if (
                extracted !== null &&
                this.currentLinkEpoch() === flight.linkEpoch &&
                this.host.getEpoch() === flight.epoch
              ) {
                const wsKnown =
                  preArrivedSnapshot?.get(extracted.seq) ??
                  this.findOperation(flight.session, extracted.seq);
                partialOp = mergeOperationView(wsKnown, extracted);
              }
              reject(
                new WriteError(
                  kind,
                  kind === 'no-answer'
                    ? `${errorMessage(error)} (the write may have been taken: look at the operations ` +
                        'and the values before writing again)'
                    : errorMessage(error),
                  code,
                  partialOp,
                ),
              );
              return;
            }
            reject(new WriteError('no-answer', errorMessage(error), null, null));
            return;
          }
          const answer = outcome.body;
          const seq = isObject(answer) ? answer['operation'] : null;
          const answered = isObject(answer) ? runIdOf(answer['run_id']) : null;
          if (!Number.isSafeInteger(seq) || (seq as number) < 0 || answered === null) {
            reject(
              new WriteError(
                'no-answer',
                'the server answered the write without an operation number',
              ),
            );
            return;
          }
          const opSeq = seq as number;
          const rawAnswerOp =
            isObject(answer) && answer['operation_record'] !== undefined
              ? readOperation(answer['operation_record'], answered)
              : null;
          const answerOp = rawAnswerOp && rawAnswerOp.seq === opSeq ? rawAnswerOp : null;
          const linkChanged = this.currentLinkEpoch() !== flight.linkEpoch;
          const runChanged =
            answered !== flight.session ||
            this.host.getState().run_id !== flight.session ||
            this.host.getEpoch() !== flight.epoch;
          if (linkChanged || runChanged) {
            const knownOp: OperationView = answerOp ?? {
              run_id: answered,
              seq: opSeq,
              state: 'unknown',
              done: false,
              peers: {},
            };
            reject(
              new WriteError(
                'no-answer',
                linkChanged
                  ? `the WebSocket connection changed before the answer to the write came (operation ${opSeq}): ` +
                      'its result will not come; look at the values before writing again'
                  : `the run ${flight.session} ended before the answer to the write came (operation ${opSeq}): ` +
                      'its result will not come; look at the values before writing again',
                linkChanged ? 'disconnected' : null,
                knownOp,
              ),
            );
            return;
          }
          const summary = flight.summary;
          const already =
            preArrivedSnapshot?.get(opSeq) ??
            this.findOperation(flight.session, opSeq) ??
            summary?.operations.find((o) => o.seq === opSeq && o.run_id === flight.session);
          const known = mergeOperationView(already, answerOp);
          if (known?.done && known.state !== 'applied') {
            reject(failedWriteError(known));
            return;
          }
          const notAllQueued = Boolean(
            options?.[REQUIRE_ALL_QUEUED] && (!isObject(answer) || answer['all_queued'] !== true),
          );
          const partialOp: OperationView = known ?? {
            run_id: answered,
            seq: opSeq,
            state: 'unknown',
            done: false,
            peers: {},
          };
          const notAllQueuedError = () =>
            new WriteError(
              'no-answer',
              `not all targets confirmed receipt of write ${opSeq}; some values may still take effect`,
              'write-not-queued',
              partialOp,
            );
          const hasUnsettledPeer =
            !partialOp.done &&
            (Object.values(partialOp.peers).some((p) => !isSettledPeerState(p.state)) ||
              flight.targetPeers.some((peer) => !Object.hasOwn(partialOp.peers, peer)));
          if (notAllQueued && !hasUnsettledPeer) {
            reject(notAllQueuedError());
            return;
          }
          const lostErr = !known?.done && summary ? lost(opSeq, summary) : null;
          const initialSettled: OperationView | WriteError | null = known?.done
            ? known
            : lostErr
              ? new WriteError(lostErr.kind, lostErr.message, lostErr.code, partialOp)
              : null;
          const activeSessionView = this.host.clock?.session.get() ?? null;
          const sameSessionView =
            activeSessionView && activeSessionView.id === flight.session ? activeSessionView : null;
          const queuedHolding = isHolding(sameSessionView);
          const enqueueClock = snapshotEnqueueClock(sameSessionView);
          const anchorSimMs = this.currentSimMs(flight.session) ?? flight.simMsAtEnqueue;
          const tracker: QueuedTracker = {
            session: flight.session,
            epoch: flight.epoch,
            linkEpoch: flight.linkEpoch,
            seq: opSeq,
            targetPeers: flight.targetPeers,
            requestedAtMs: flight.requestedAtMs,
            queuedHolding,
            enqueueClock,
            anchorSimMs,
            defaultTimeoutMs: flight.defaultTimeoutMs,
            lastOperation: known ?? null,
            settled: initialSettled,
            waiters: new Set(),
            doneListeners: new Set(),
          };
          if (initialSettled === null) {
            this.trackers.add(tracker);
          }
          const onSettled = (listener: (outcome: OperationView | WriteError) => void) => {
            if (tracker.settled !== null) {
              listener(tracker.settled);
              return () => undefined;
            }
            tracker.doneListeners.add(listener);
            return () => {
              tracker.doneListeners.delete(listener);
            };
          };
          if (notAllQueued) {
            const partialErr = notAllQueuedError();
            const partialTracker: PartialQueuedTracker = {
              run_id: tracker.session,
              seq: tracker.seq,
              operation: partialOp,
              [ON_SETTLED]: onSettled,
            };
            Object.defineProperty(partialErr, PARTIAL_QUEUED_TRACKER, {
              value: partialTracker,
              enumerable: false,
              configurable: true,
              writable: false,
            });
            reject(partialErr);
            return;
          }
          const queued: InternalQueuedOperation = {
            run_id: tracker.session,
            seq: tracker.seq,
            applied: (waitOptions?: WriteWaitOptions) => this.waitForApplied(tracker, waitOptions),
            [ON_SETTLED]: onSettled,
            [GET_SETTLED]: () => tracker.settled,
            [GET_LAST_OPERATION]: () => this.knownOperationFor(tracker),
            [ENQUEUE_CLOCK]: tracker.enqueueClock,
            [REQUESTED_AT_MS]: tracker.requestedAtMs,
            [DEFAULT_TIMEOUT_MS]: tracker.defaultTimeoutMs,
          };
          Object.defineProperty(queued, QUEUED_ON_SETTLED_SYMBOL, {
            value: onSettled,
            enumerable: false,
            configurable: true,
            writable: false,
          });
          if (onQueuedSync) {
            try {
              onQueuedSync(opSeq, queued);
            } catch (error) {
              this.host.onError(error);
            }
          }
          resolve(queued);
        });
      } catch (error) {
        if (this.inFlight.delete(flight)) {
          reject(
            new WriteError(
              flight.dispatched ? 'no-answer' : 'refused',
              errorMessage(error),
              flight.dispatched ? null : 'transport-error',
            ),
          );
        }
      }
    });
  }
}
