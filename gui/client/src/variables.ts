import type { HttpTransport } from './http';
import { ProtocolError, type VariableAvailability } from './protocol';
import { ErrorSink, Readable, Writable, rethrowLater } from './values';
import {
  ClientVariables,
  InternalQueuedOperation,
  NO_VARIABLES,
  OPERATIONS_KEPT,
  OperationView,
  QueuedOperation,
  WATCH_PERIOD_MS,
  VariableRef,
  VariableWatch,
  VariablesLink,
  VariablesState,
  VariablesStatus,
  WatchOptions,
  WatchProblem,
  WriteClockSource,
  WriteOptions,
  isObject,
  keyOf,
  numberOrNull,
  runIdOf,
  text,
} from './variables-types';
import { PausedSettlement, WatchLimits, WatchRegistry } from './variables-watches';
export type { PausedSettlement } from './variables-watches';
import { readOperation, readVariables } from './variables-wire';
import { WriteTracker } from './variables-writes';

export {
  DEFAULT_TIMEOUT_MS,
  ENQUEUE_CLOCK,
  GET_LAST_OPERATION,
  GET_SETTLED,
  HISTORY_MAX,
  HISTORY_TOTAL_MAX,
  ON_SETTLED,
  OPERATIONS_KEPT,
  REQUESTED_AT_MS,
  RUN_EPOCH,
  WATCH_PERIODS_MS,
  WATCH_PERIOD_MS,
  WATCH_PERIOD_MS_MAX,
  WATCH_PERIOD_MS_MIN,
  WRITE_TIMEOUT_MS,
  WriteError,
} from './variables-types';
export type {
  ClientVariables,
  EnqueueClock,
  HistoryPoint,
  InitialCatalogCode,
  InitialCatalogStatus,
  InternalClientVariables,
  InternalQueuedOperation,
  OperationPeer,
  OperationView,
  QueuedOperation,
  VariableInfo,
  VariablePeer,
  VariableReading,
  VariableRef,
  VariableValue,
  VariableWatch,
  VariablesLink,
  VariablesState,
  VariablesStatus,
  WatchOptions,
  WatchProblem,
  WatchValues,
  WaveformGapKind,
  WriteAppliedWaitOptions,
  WriteClockSource,
  WriteOptions,
  WriteTargetRef,
  WriteWaitOptions,
} from './variables-types';
export {
  capturePeerTarget,
  capturePeerTargets,
  copyWriteTargetRef,
  copyWriteTargets,
  isAbortSignalLike,
  isValidWriteTargetRef,
  readOperation,
  readVariables,
  validateWriteOptions,
  validateWriteTargetsMap,
  validateWriteWaitOptions,
} from './variables-wire';

const feedByState = new WeakMap<Readable<VariablesState>, VariablesFeed>();

/**
 * ECU variables: list and state, value watches, writes and their results. No framework needed.
 */
export class VariablesFeed implements Omit<ClientVariables, 'bind'> {
  private instanceId: string | null = null;
  private epoch = 0;
  private lastValuesSimMs: number | null = null;
  private settlementSeq = 0;
  private resumedBeforeHello = false;
  private resyncedBeforeHello = false;
  private readonly defaultWatchPeriod: number;
  private readonly lastPeerIncarnations = new Map<string, string>();
  private readonly peerConnSigs = new Map<string, string>();
  private readonly peerEpochMap = new Map<string, number>();
  private peerEpochSeq = 0;
  private notReadyCounter = 0;
  private readonly stateValue: Writable<VariablesState>;
  private readonly operationsValue: Writable<readonly OperationView[]>;
  private readonly problemValue: Writable<WatchProblem | null>;
  private readonly valuesSimMsValue: Writable<number | null>;
  private readonly settlementTickValue: Writable<number>;
  private readonly watches: WatchRegistry;
  private readonly writes: WriteTracker;

  readonly state: Readable<VariablesState>;
  readonly operations: Readable<readonly OperationView[]>;
  readonly watchProblem: Readable<WatchProblem | null>;
  readonly valuesSimMs: Readable<number | null>;

  constructor(
    link: VariablesLink,
    http: HttpTransport,
    onError: ErrorSink = rethrowLater,
    /** Limits (from limits of api/app; the defaults until then). */
    limits: () => WatchLimits = () => ({}),
    clock?: WriteClockSource,
    defaultWatchPeriodMs: number = WATCH_PERIOD_MS,
    onMinPeriodChange?: (minPeriodMs: number | null) => void,
  ) {
    this.defaultWatchPeriod = defaultWatchPeriodMs;
    this.stateValue = new Writable<VariablesState>(NO_VARIABLES, Object.is, onError);
    this.operationsValue = new Writable<readonly OperationView[]>([], Object.is, onError);
    this.problemValue = new Writable<WatchProblem | null>(null, Object.is, onError);
    this.valuesSimMsValue = new Writable<number | null>(null, Object.is, onError);
    this.settlementTickValue = new Writable<number>(0, Object.is, onError);
    this.state = this.stateValue.readonly();
    this.operations = this.operationsValue.readonly();
    this.watchProblem = this.problemValue.readonly();
    this.valuesSimMs = this.valuesSimMsValue.readonly();
    feedByState.set(this.state, this);
    this.watches = new WatchRegistry({
      send: (message) => link.send(message),
      onError,
      limits,
      defaultWatchPeriodMs,
      clearProblem: () => this.problemValue.set(null),
      ...(onMinPeriodChange ? { onMinPeriodChange } : {}),
      onSync: () => this.settlementTickValue.set(++this.settlementSeq),
      isUnavailable: (key) => {
        const cut = key.indexOf('\u0000');
        if (cut < 0) return false;
        return (
          this.stateValue
            .get()
            .availability.get(key.slice(0, cut))
            ?.get(key.slice(cut + 1)) === 'inactive'
        );
      },
      isPeerDisconnected: (key) => {
        const cut = key.indexOf('\u0000');
        if (cut < 0) return false;
        const state = this.stateValue.get();
        if (state.status !== 'ready') return false;
        const peerName = key.slice(0, cut);
        const peer = state.peers.find((p) => p.name === peerName);
        return peer === undefined || !peer.connected;
      },
    });
    this.writes = new WriteTracker({
      http,
      onError,
      clock,
      getState: () => this.stateValue.get(),
      getOperations: () => this.operationsValue.get(),
      getInstanceId: () => this.instanceId,
      getEpoch: () => this.epoch,
      getLastValuesSimMs: () => this.lastValuesSimMs,
      getLinkEpoch: () => clock?.epoch?.get() ?? 0,
      ...(clock?.epoch
        ? { subscribeLinkEpoch: (listener: () => void) => clock.epoch!.subscribe(listener) }
        : {}),
    });
    link.onBatch((batch, current) => this.receive(batch, current));
    if (clock) {
      const reevaluate = () => this.writes.evaluateAllWaiters();
      clock.connection.subscribe(reevaluate);
      clock.ready.subscribe(reevaluate);
      clock.rejected.subscribe(reevaluate);
      clock.incompatible.subscribe(reevaluate);
      clock.session.subscribe(reevaluate);
    }
    this.stateValue.subscribe(() => this.writes.evaluateAllWaiters());
  }

  // --- Connection -----------------------------------------------------------------------------

  /** Messages sent right after connecting (after authentication): all current subscriptions. */
  resume(): unknown[] {
    this.resumedBeforeHello = true;
    return this.watches.resume();
  }

  /** The client was closed: fail the pending writes (including those waiting for the HTTP answer). Watches stay. */
  dispose(): void {
    this.writes.dispose();
  }

  // --- Notifications --------------------------------------------------------------------------

  onInstance(instance: string): void {
    if (this.instanceId === instance) return;
    const hadInstance = this.instanceId !== null;
    this.instanceId = instance;
    if (hadInstance) this.enter(null, true);
  }

  /**
   * Applies messages belonging to the previous session (`beforeBatch`) while `SessionFeed`
   * still holds that session, and processes connection-level resyncs/watch errors across any
   * superseded intermediate runs (`skippedBatch`) before `SessionFeed` commits the final run.
   */
  beforeRunSwitch(
    beforeBatch: readonly unknown[],
    skippedBatch: readonly unknown[],
    current: () => boolean = () => true,
  ): void {
    let sawResync = false;
    const preSwitch: unknown[] = [];
    for (const message of beforeBatch) {
      if (isObject(message) && message['type'] === 'resync') {
        sawResync = true;
      } else {
        preSwitch.push(message);
      }
    }
    if (preSwitch.length > 0) {
      this.receive(preSwitch, current);
      if (!current()) return;
    }
    for (const message of skippedBatch) {
      if (!current()) return;
      if (!isObject(message)) continue;
      const type = message['type'];
      if (type === 'resync') {
        sawResync = true;
      } else if (type === 'error') {
        const code = message['code'];
        if (code === 'invalid-watch' || code === 'too-many-watches') {
          this.problemValue.set({ code, message: text(message['message']) });
        }
      }
    }
    if (sawResync && current()) {
      this.resyncedBeforeHello = true;
      this.watches.resyncWatches();
    }
  }

  /**
   * Clears the previous run's observable variable state synchronously before `SessionFeed`
   * notifies `session` subscribers of a new run, returning the deferred variable notifications.
   */
  stageRunSwitch(
    instance: string | null,
    sessionId: string | null,
    instanceChanged: boolean,
  ): () => void {
    if (instance !== null) this.instanceId = instance;
    return this.prepareEnter(sessionId, instanceChanged, 'unknown');
  }

  /**
   * Advances `valuesSimMs` from any matching-run `values` frames in the incoming batch before
   * `SessionFeed` notifies `session` subscribers, returning the deferred notification.
   */
  stageValuesSimMs(batch: readonly unknown[], sessionId: string | null): () => void {
    if (sessionId === null || this.stateValue.get().run_id !== sessionId) {
      return () => undefined;
    }
    let next: number | null = null;
    for (const m of batch) {
      if (!isObject(m)) continue;
      if (m['type'] === 'resync') break;
      if (m['type'] !== 'values' || runIdOf(m['run_id']) !== sessionId || !isObject(m['peers'])) {
        continue;
      }
      const watchId = numberOrNull(m['watch_id']);
      if (watchId === null || !this.watches.hasActiveBucketId(watchId)) {
        continue;
      }
      const simMs = numberOrNull(m['sim_ms']);
      if (simMs === null) continue;
      const floor = next ?? this.lastValuesSimMs;
      if (floor === null || simMs > floor) {
        next = simMs;
      }
    }
    if (next === null) return () => undefined;
    this.lastValuesSimMs = next;
    this.writes.evaluateAllWaiters();
    return this.valuesSimMsValue.setDeferred(next);
  }

  private receive(batch: readonly unknown[], current: () => boolean = () => true): void {
    const touched = new Set<string>();
    let touchedAll = false;
    let sawValues = false;
    let operations: OperationView[] | null = null;
    let fresh: OperationView[] = [];
    // Apply the operation results received so far before the run changes (so settled results that arrived in the same
    // batch do not turn into "unknown" at the switch)
    const flush = () => {
      if (operations) this.setOperations(operations, fresh, current);
      operations = null;
      fresh = [];
    };
    for (const message of batch) {
      if (!current()) return;
      if (!isObject(message)) continue;
      switch (message['type']) {
        case 'resync': {
          flush();
          if (!current()) return;
          this.watches.markAwaitingRefresh();
          this.resyncedBeforeHello = true;
          this.watches.resyncWatches();
          touchedAll = true;
          break;
        }
        case 'hello': {
          flush();
          if (!current()) return;
          const summary = message['session'];
          const nextInstance = runIdOf(message['instance']);
          const instanceChanged =
            this.instanceId !== null && nextInstance !== null && this.instanceId !== nextInstance;
          if (nextInstance !== null) this.instanceId = nextInstance;
          if (instanceChanged) this.enter(null, true);
          if (!current()) return;
          const id = isObject(summary) ? runIdOf(summary['id']) : null;
          const hadFreshRegistration = this.resumedBeforeHello || this.resyncedBeforeHello;
          this.resumedBeforeHello = false;
          this.resyncedBeforeHello = false;
          if (isObject(summary) && id !== null) {
            const instance = this.instanceId;
            if (id !== this.stateValue.get().run_id) {
              this.enter(id);
              if (!current()) return;
            }
            this.watches.ensureRegistered();
            const sameIdentity = () =>
              current() && this.instanceId === instance && this.stateValue.get().run_id === id;
            const variables = summary['variables'];
            if (sameIdentity() && variables !== undefined) {
              let notifyOperations: () => void = () => undefined;
              const listed: OperationView[] = [];
              if (isObject(variables) && Array.isArray(variables['operations'])) {
                let currentOps = this.operationsValue.get();
                for (const entry of variables['operations']) {
                  const operation = readOperation(entry, id);
                  if (operation) {
                    listed.push(operation);
                    currentOps = this.withOperation(currentOps, operation);
                  }
                }
                notifyOperations = this.prepareOperations(currentOps, listed, sameIdentity);
              }
              let next: VariablesState;
              try {
                next = readVariables(variables, id);
              } catch (error) {
                if (!(error instanceof ProtocolError)) throw error;
                next = {
                  ...NO_VARIABLES,
                  run_id: id,
                  status: 'failed',
                  reason: error.message,
                  initial: {
                    state: 'failed',
                    code: 'protocol',
                    peer: null,
                    reason: error.message,
                  },
                };
              }
              if (next.status === 'ended' || next.status === 'failed') {
                this.watches.clearAwaitingRefresh();
              }
              this.invalidateRestartedPeerReadings(next, touched);
              this.recordUpstreamEpochs(next);
              this.stateValue.set(next);
              notifyOperations();
              if (
                sameIdentity() &&
                this.stateValue.get() === next &&
                isObject(variables) &&
                Array.isArray(variables['operations'])
              ) {
                const fromSeq = variables['operations_from_seq'];
                const openOmitted = variables['operations_open_omitted'];
                if (Number.isSafeInteger(fromSeq)) {
                  this.writes.forgetLost(id, {
                    operations: listed,
                    fromSeq: fromSeq as number,
                    openOmitted: typeof openOmitted === 'number' && openOmitted > 0,
                  });
                }
              }
            }
          } else {
            this.enter(null, false, 'unknown');
            if (!hadFreshRegistration) {
              this.watches.invalidateAskedBuckets();
            }
          }
          touchedAll = true;
          break;
        }
        case 'session': {
          const summary = message['session'];
          const id = isObject(summary) ? runIdOf(summary['id']) : null;
          // Another run started: its variable notification (variables) follows. Unknown until then
          if (id !== null && id !== this.stateValue.get().run_id) {
            flush();
            if (!current()) return;
            this.enter(id);
            if (!current()) return;
            if (this.stateValue.get().run_id !== id) break;
            touchedAll = true;
          }
          if (id !== null) this.watches.ensureRegistered();
          break;
        }
        case 'variables': {
          const id = runIdOf(message['run_id']);
          if (id === null) break;
          const details = message['variables'];
          const existing = this.stateValue.get().run_id;
          if (id !== existing) {
            flush();
            if (!current()) return;
            if (this.stateValue.get().run_id !== id) {
              this.enter(id);
              if (!current()) return;
              if (this.stateValue.get().run_id !== id) break;
              touchedAll = true;
            }
          }
          this.watches.ensureRegistered();
          let next: VariablesState;
          try {
            next = readVariables(details, id);
          } catch (error) {
            if (!(error instanceof ProtocolError)) throw error;
            next = {
              ...NO_VARIABLES,
              run_id: id,
              status: 'failed',
              reason: error.message,
              initial: {
                state: 'failed',
                code: 'protocol',
                peer: null,
                reason: error.message,
              },
            };
          }
          if (next.status === 'ended' || next.status === 'failed') {
            this.watches.clearAwaitingRefresh();
          }
          this.invalidateRestartedPeerReadings(next, touched);
          this.recordUpstreamEpochs(next);
          this.stateValue.set(next);
          break;
        }
        case 'values': {
          const activeSession = this.stateValue.get().run_id;
          if (activeSession === null || runIdOf(message['run_id']) !== activeSession) break;
          if (
            this.watches.takeValues(message, touched, (simMs) => {
              if (this.lastValuesSimMs === null || simMs > this.lastValuesSimMs) {
                this.lastValuesSimMs = simMs;
                this.valuesSimMsValue.set(simMs);
                this.writes.evaluateAllWaiters();
              }
            })
          ) {
            sawValues = true;
          }
          break;
        }
        case 'operation': {
          const id = runIdOf(message['run_id']);
          if (id === null || id !== this.stateValue.get().run_id) break;
          const operation = readOperation(message, id);
          if (operation) {
            operations = this.withOperation(operations ?? this.operationsValue.get(), operation);
            fresh.push(operation);
          }
          break;
        }
        case 'availability': {
          // Replaces the states of each participant listed. A disconnection changes nothing: the last states stay
          const id = this.stateValue.get().run_id;
          if (runIdOf(message['run_id']) !== id || id === null) break;
          if (this.takeAvailability(message['peers'])) touchedAll = true;
          break;
        }
        case 'error': {
          // A watch was refused: on this connection, the values of that subscription do not arrive
          const code = message['code'];
          if (code === 'invalid-watch' || code === 'too-many-watches') {
            this.problemValue.set({ code, message: text(message['message']) });
          }
          break;
        }
      }
    }
    flush();
    if (current() && (touchedAll || touched.size > 0))
      this.watches.publish(touchedAll ? null : touched, current);
    if (current() && sawValues) this.settlementTickValue.set(++this.settlementSeq);
  }

  /**
   * Detects per-peer launch generation changes (distinct non-empty `incarnation` within the same
   * run) and drops only that peer's cached readings so UI widgets show `waiting` until the new
   * generation's first sample arrives. Same-incarnation reconnects and temporary disconnects
   * (empty/omitted incarnation while stopped) keep their cached readings intact.
   */
  currentNotReadySeq(): number {
    return this.notReadyCounter;
  }

  currentPeerEpoch(peer: string): number {
    return this.peerEpochMap.get(peer) ?? 0;
  }

  private recordUpstreamEpochs(next: VariablesState): void {
    if (next.status !== 'ready') {
      this.notReadyCounter += 1;
    }
    const seen = new Set<string>();
    for (const peer of next.peers) {
      seen.add(peer.name);
      const hasTarget =
        typeof peer.incarnation === 'string' &&
        peer.incarnation.length > 0 &&
        typeof peer.connection_id === 'number' &&
        Number.isSafeInteger(peer.connection_id) &&
        peer.connection_id >= 1;
      const conn = peer.connected ? '1' : '0';
      const sig = hasTarget ? `${conn}:${peer.incarnation}\u0000${peer.connection_id}` : conn;
      const prev = this.peerConnSigs.get(peer.name);
      if (prev === undefined) {
        this.peerConnSigs.set(peer.name, sig);
      } else if (prev !== sig) {
        this.peerEpochMap.set(peer.name, ++this.peerEpochSeq);
        this.peerConnSigs.set(peer.name, sig);
      }
      const avail = next.availability.get(peer.name);
      if (avail) {
        for (const [varName, status] of avail) {
          this.watches.setAvailability(keyOf(peer.name, varName), status !== 'inactive');
        }
      }
      if (!peer.connected) {
        this.watches.markPeerDisconnected(peer.name);
      }
    }
    for (const [name, prev] of [...this.peerConnSigs]) {
      if (!seen.has(name) && prev !== '') {
        this.peerEpochMap.set(name, ++this.peerEpochSeq);
        this.peerConnSigs.set(name, '');
        this.watches.markPeerDisconnected(name);
      }
    }
  }

  private invalidateRestartedPeerReadings(next: VariablesState, touched: Set<string>): void {
    for (const peer of next.peers) {
      const incarnation = peer.incarnation;
      if (typeof incarnation !== 'string' || incarnation.length === 0) continue;
      const previous = this.lastPeerIncarnations.get(peer.name);
      if (previous !== undefined && previous !== incarnation) {
        this.watches.clearPeerReadings(peer.name, touched, peer.connection_id);
      }
      this.lastPeerIncarnations.set(peer.name, incarnation);
    }
  }

  /** Returns whether any state changed. Only the availability table changes: `peers` keeps its identity. */
  private takeAvailability(peers: unknown): boolean {
    if (!isObject(peers)) return false;
    const state = this.stateValue.get();
    let next: Map<string, ReadonlyMap<string, VariableAvailability>> | null = null;
    for (const peer of state.peers) {
      const told = peers[peer.name];
      if (!isObject(told)) continue;
      const before = state.availability.get(peer.name);
      const states = new Map<string, VariableAvailability>(
        peer.variables.map((v) => {
          if (!Object.hasOwn(told, v.name)) return [v.name, 'active'];
          const raw = told[v.name];
          return [
            v.name,
            raw === 'active' || raw === 'inactive' || raw === 'unknown' ? raw : 'unknown',
          ];
        }),
      );
      if (
        before?.size === states.size &&
        [...states].every(([name, value]) => before.get(name) === value)
      )
        continue;
      for (const [name, value] of states) {
        this.watches.setAvailability(keyOf(peer.name, name), value !== 'inactive');
      }
      next ??= new Map(state.availability);
      next.set(peer.name, states);
    }
    if (!next) return false;
    this.stateValue.set({ ...state, availability: next });
    return true;
  }

  /**
   * Switched to another run: drop the previous run's values, histories and operations. Writes waiting for the previous
   * run's result are failed, since the result will not come.
   */
  private enter(
    session: string | null,
    force = false,
    status: VariablesStatus = 'unknown',
  ): VariablesState {
    this.prepareEnter(session, force, status)();
    return this.stateValue.get();
  }

  private prepareEnter(
    runId: string | null,
    force = false,
    status: VariablesStatus = 'unknown',
  ): () => void {
    const current = this.stateValue.get();
    if (!force && runId === current.run_id && status === current.status) {
      return () => undefined;
    }
    // Clear every observable part before notifying any subscriber. A subscriber can synchronously
    // fetch the new run, so it must never observe or revive the previous run's values or schema.
    this.epoch += 1;
    this.lastValuesSimMs = null;
    this.lastPeerIncarnations.clear();
    if (status !== 'ready') {
      this.notReadyCounter += 1;
    }
    for (const [name, prevSig] of [...this.peerConnSigs]) {
      if (prevSig !== '') {
        this.peerEpochMap.set(name, ++this.peerEpochSeq);
        this.peerConnSigs.set(name, '');
      }
    }
    this.watches.clearReadingsAndHistories();
    const initial = { ...NO_VARIABLES, run_id: runId, status };
    const notifyValuesSimMs = this.valuesSimMsValue.setDeferred(null);
    const notifyOperations = this.operationsValue.setDeferred([]);
    const notifyState = this.stateValue.setDeferred(initial);
    const notifyWatches = this.watches.deferClearHandleValues();
    this.writes.failForRunSwitch(runId, force);
    return () => {
      notifyValuesSimMs();
      notifyOperations();
      notifyState();
      notifyWatches();
    };
  }

  // --- Operations & Four-Stage Write -----------------------------------------------------------

  private withOperation(
    operations: readonly OperationView[],
    operation: OperationView,
  ): OperationView[] {
    const at = operations.findIndex((o) => o.seq === operation.seq);
    // A settled operation never changes again (an old state arriving late does not set it back)
    if (at >= 0 && operations[at]?.done) return [...operations];
    const next =
      at >= 0 ? operations.map((o, i) => (i === at ? operation : o)) : [...operations, operation];
    return next.length > OPERATIONS_KEPT ? next.slice(next.length - OPERATIONS_KEPT) : next;
  }

  private setOperations(
    operations: readonly OperationView[],
    fresh: readonly OperationView[] = [],
    current: () => boolean = () => true,
  ): void {
    this.prepareOperations(operations, fresh, current)();
  }

  private prepareOperations(
    operations: readonly OperationView[],
    fresh: readonly OperationView[],
    current: () => boolean,
  ): () => void {
    if (!current()) return () => undefined;
    // Install the observable list and settle confirmed results before any subscriber runs.
    const notify = this.operationsValue.setDeferred(operations);
    this.writes.reconcileOperations(operations, fresh);
    return notify;
  }

  enqueue(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
  ): Promise<QueuedOperation> {
    return this.writes.enqueue(writes, options);
  }

  /**
   * Internal path for `VariableBinder`: invokes `onQueuedSync(seq, queued)` synchronously when the HTTP 200 answer
   * arrives so unified binder state updates in the same turn with passive `ON_SETTLED` settlement.
   */
  enqueueWithSyncHook(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
    onQueuedSync?: (seq: number, queued: InternalQueuedOperation) => void,
    httpTimeoutMs?: number,
  ): Promise<InternalQueuedOperation> {
    return this.writes.enqueueWithSyncHook(writes, options, onQueuedSync, httpTimeoutMs);
  }

  defaultWatchPeriodMs(): number {
    return this.defaultWatchPeriod;
  }

  write(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
  ): Promise<OperationView> {
    return this.writes.write(writes, options);
  }

  // --- watch ----------------------------------------------------------------------------------

  watch(variables: readonly VariableRef[] | 'all', options: WatchOptions = {}): VariableWatch {
    return this.watches.watch(variables, options);
  }

  isStale(ref: VariableRef): boolean {
    return this.watches.isStale(ref);
  }

  runEpoch(): number {
    return this.epoch;
  }

  /** Latest non-empty launch `incarnation` observed for `peer` in the current run. */
  peerIncarnation(peer: string): string | undefined {
    return this.lastPeerIncarnations.get(peer);
  }

  currentFrameGen(): number {
    return this.watches.currentFrameGen();
  }

  readingFrameGen(ref: VariableRef): number | null {
    return this.watches.readingFrameGen(ref);
  }

  pausedSettlementFor(ref: VariableRef): PausedSettlement | null {
    return this.watches.pausedSettlementFor(ref);
  }

  subscribeSettlement(listener: () => void): () => void {
    return this.settlementTickValue.subscribe(listener);
  }
}

/** Internal helper: associates a wrapped `Readable<VariablesState>` with its `VariablesFeed`. */
export function registerVariablesState(state: Readable<VariablesState>, feed: VariablesFeed): void {
  feedByState.set(state, feed);
}

/** Internal helper: latest monotonic `values` frame generation received by `vars`. */
export function currentValuesFrameGen(vars: ClientVariables): number {
  return feedByState.get(vars.state)?.currentFrameGen() ?? 0;
}

/** Internal helper: monotonic counter incremented before subscriber flush whenever variables become non-ready. */
export function variablesNotReadySeq(vars: ClientVariables): number {
  return feedByState.get(vars.state)?.currentNotReadySeq() ?? 0;
}

/** Internal helper: monotonic per-peer connection/generation epoch incremented before subscriber flush. */
export function variablesPeerEpoch(vars: ClientVariables, peer: string): number {
  return feedByState.get(vars.state)?.currentPeerEpoch(peer) ?? 0;
}

/** Internal helper: generation of the `values` frame that last reported `ref` (null if none). */
export function readingFrameGenFor(vars: ClientVariables, ref: VariableRef): number | null {
  return feedByState.get(vars.state)?.readingFrameGen(ref) ?? null;
}

/** Internal helper: latest paused settlement for `ref`'s owning watch bucket (null while unsynced or unseen). */
export function pausedSettlementFor(
  vars: ClientVariables,
  ref: VariableRef,
): PausedSettlement | null {
  return feedByState.get(vars.state)?.pausedSettlementFor(ref) ?? null;
}

/** Internal helper: subscribes to every `values` frame arrival and watch-sync completion on `vars`. */
export function subscribeValuesSettlement(vars: ClientVariables, listener: () => void): () => void {
  const feed = feedByState.get(vars.state);
  return feed ? feed.subscribeSettlement(listener) : () => undefined;
}
