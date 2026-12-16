import type { ConnectionState } from './connection';
import { ActionError } from './front-types';
import type { VariableAvailability } from './protocol';
import { sameRunTarget, type RunTarget } from './session';
import { Reason, SessionView, isHolding, launcherAnswer } from './session-state';
import { ErrorSink, Readable, Writable, callEach } from './values';
import {
  ValueCondition,
  WriteBlock,
  WriteOutcomePhase,
  WriteStatus,
  WriteValue,
  hasRange,
  pauseStopPointOf,
  sameCondition,
  sameEditableSchema,
  valueCondition,
  writeBlock,
} from './variable-state';
import { failedWriteError } from './variables-wire';
import { TIMER_MAX_MS } from './variables-types';
import { settleItemPhase } from './write-outcome';
import {
  HistoryPoint,
  InternalQueuedOperation,
  ON_SETTLED,
  OperationView,
  QueuedOperation,
  VariableInfo,
  VariableReading,
  VariableRef,
  VariableWatch,
  VariablesState,
  WatchOptions,
  WriteError,
  WriteOptions,
} from './variables';

// Binding of one variable to one screen widget (client.variables.bind), and the single-authority
// GuiClient-scoped VariableBinder that serializes all normal writes (writeLatest / bind.write,
// variable.enqueue, variable.write, enqueueVariables, writeVariables, momentary) per key with
// monotonic entrySeq, lexicographical multi-key atomic reservation, pre-transport final gating,
// and the compound step-and-read exclusion seam. No framework needed.

/** Options of client.variables.bind. */
export interface BindOptions {
  /** Interval at which values are received (ms; default WATCH_PERIOD_MS). */
  periodMs?: number;
  /** Number of history points to keep (for graphs; default 0). */
  history?: number;
  /** Do not allow writes to a variable without a range (min and max) (sliders). Meanwhile block is `no-range`. */
  needsRange?: boolean;
  /**
   * Do not allow writes while there is no value (read or sent) (widgets that move from the value: sliders). Meanwhile
   * block is `no-value`.
   */
  needsValue?: boolean;
  /**
   * Whether to receive values from the start (default true). If false, nothing is watched until setVisible(true) is
   * called (so that only widgets visible on the screen receive values).
   */
  visible?: boolean;
}

/** Current state of one variable (the value of VariableBinding.state). */
export interface BoundVariable {
  /** Which variable. */
  readonly ref: VariableRef;
  /** Definition of the variable (undefined if it is not in the current run). */
  readonly info: VariableInfo | undefined;
  /** The last value (undefined if none yet, or if values are not received (visible is false)). */
  readonly reading: VariableReading | undefined;
  /**
   * Whether the ECU uses the variable now (`unknown` if the variable is not in the current run). Information only: it
   * does not enter condition or block, and a disconnection does not change it.
   */
  readonly availability: VariableAvailability;
  /** State of the value (stale, none yet, the value at the paused time and so on). */
  readonly condition: ValueCondition;
  /** Why the variable cannot be written now (null if it can). */
  readonly block: WriteBlock | null;
  /**
   * When block is `launcher`: the launcher's reason, as it wrote it in `allowed.write` of its `state` (`code`, such as
   * `scenario-running`, and one English sentence). null otherwise.
   */
  readonly launcherReason: Reason | null;
  /**
   * Status of the last write to this variable (in the current run). Every bind of the same variable sees the same
   * status.
   */
  readonly writeStatus: WriteStatus;
  /**
   * The value sent whose result has not arrived yet (null if none). If set, a widget shows it instead of the value
   * read (so a switch that was clicked does not appear to flip back while the result is pending). Cleared when the run
   * changes.
   */
  readonly pending: WriteValue | null;
}

/**
 * Binding to one variable. Call close() when done with it.
 */
export interface VariableBinding {
  /** Which variable. */
  readonly ref: VariableRef;
  /**
   * The current state. get() always builds it from the current state (it does not depend on the order of subscribers).
   */
  readonly state: Readable<BoundVariable>;
  /**
   * History (oldest first; only when BindOptions.history asks for it and values are being received; empty otherwise). A
   * new array on every call.
   */
  history(): HistoryPoint[];
  /**
   * Writes. Does nothing when the variable cannot be written (block of state). If the server has not received the
   * previous write yet, the value is held instead of sent, and once the server receives it only the last value is sent
   * (so dragging a slider or repeating a key does not pile up writes; at that point it checks again that the run is the
   * same and the variable can still be written, and if not, nothing is sent and writeStatus is `dropped`). A write
   * whose result never came is not resent. The result appears in writeStatus of state (no Promise is returned).
   */
  write(value: WriteValue): void;
  /**
   * Shows an error the widget found before sending (not a number, out of range and so on) as the write status
   * (`invalid`). Leaves alone the write being sent, the write waiting for its result and the next value held.
   */
  reject(message: string): void;
  /**
   * Clears a client-side `invalid` write status back to `idle`. Does nothing for any other status
   * (`sending`, `queued`, `applied`, `refused`, `failed`, `dropped`, `no-answer`, `closed`) and
   * leaves in-flight writes and pending values alone.
   */
  clearInvalid(): void;
  /**
   * Whether to receive values (widgets that watch only while visible call it whenever they show or hide). While false,
   * reading is undefined.
   */
  setVisible(visible: boolean): void;
  /** Stops (cleans up the watch and the subscriptions). write, reject and setVisible do nothing afterwards. */
  close(): void;
}

/** Text used when a held value was not sent (dropped of WriteStatus). */
export const DROPPED_MESSAGE =
  'the value kept back was not sent: the variable cannot be written any more ' +
  '(the run ended or another one started, the ECU is not connected, or the launcher does not take writes now). ' +
  'Check the value and write it again';

const COMPOUND_BLOCK_MESSAGE =
  'a step-and-read operation is in progress: wait until it finishes before writing';

/** What bind reads (the client's state). */
export interface BindingSources {
  readonly variables: {
    readonly state: Readable<VariablesState>;
    watch(variables: readonly VariableRef[], options?: WatchOptions): VariableWatch;
    enqueue(
      writes: Record<string, Record<string, number | boolean | string>>,
      options?: WriteOptions,
    ): Promise<QueuedOperation>;
    enqueueWithSyncHook?(
      writes: Record<string, Record<string, number | boolean | string>>,
      options?: WriteOptions,
      onQueuedSync?: (seq: number, queued: InternalQueuedOperation) => void,
      httpTimeoutMs?: number,
    ): Promise<InternalQueuedOperation>;
    isStale(ref: VariableRef): boolean;
    runEpoch(): number;
    defaultWatchPeriodMs?(): number;
  };
  readonly connectionState?: Readable<ConnectionState>;
  readonly ready: Readable<boolean>;
  readonly rejected?: Readable<boolean>;
  readonly incompatible?: Readable<string | null>;
  readonly connectionEpoch: () => number;
  readonly subscribeConnectionEpoch?: (listener: () => void) => () => void;
  readonly session: Readable<SessionView | null>;
  readonly currentTarget?: () => RunTarget | null;
  readonly onError: ErrorSink;
}

/** Options for explicit Promise-returning writes routed through `VariableBinder.enqueueExplicit`. */
export interface BinderEnqueueOptions {
  readonly pinnedTarget: RunTarget | null;
  readonly writeOptions?: WriteOptions;
  /** Optional monotonic deadline (`Date.now()` ms) checked in the final pre-transport gate and forwarded to HTTP. */
  readonly deadline?: number;
  readonly signal?: AbortSignal;
  /** Caller-provided synchronous gate check (`closed`, `rejected`, `incompatible`, `offline`, etc.). */
  readonly checkGate: () => ActionError | null;
  /** Converts transport/settlement errors to `ActionError` for `VariableView.problem`. */
  readonly toActionError?: (error: unknown) => ActionError;
  /** When true (e.g. `createMomentary`), participates in admission/serialization/gating without mutating `VariableView.problem`/`write_status`. */
  readonly silentView?: boolean;
}

interface WriteOwner {
  readonly ownerId: number;
  readonly kind: 'latest' | 'explicit';
  readonly keys: readonly string[];
  readonly session: string;
  readonly runEpoch: number;
}

interface PendingLatestSlot {
  readonly entrySeq: number;
  readonly value: WriteValue;
}

interface ExplicitAdmission {
  readonly ownerId: number;
  readonly keys: readonly string[];
  readonly refsByKey: ReadonlyMap<string, VariableRef>;
  readonly valuesByKey: ReadonlyMap<string, WriteValue>;
  readonly grouped: Record<string, Record<string, WriteValue>>;
  /** Exact wire key order per peer (`Object.keys(grouped[peer])`), matching JSON serialization order. */
  readonly wirePeerKeys: ReadonlyMap<string, readonly string[]>;
  readonly session: string;
  readonly runEpoch: number;
  readonly pinnedTarget: RunTarget | null;
  readonly writeOptions: WriteOptions | undefined;
  readonly deadline: number | undefined;
  readonly signal: AbortSignal | undefined;
  readonly checkGate: () => ActionError | null;
  readonly toActionError: ((error: unknown) => ActionError) | undefined;
  readonly silentView: boolean;
  readonly resolve: (queued: InternalQueuedOperation) => void;
  readonly reject: (error: unknown) => void;
  onAbort: (() => void) | null;
  waitTimer: ReturnType<typeof setTimeout> | undefined;
  state: 'waiting' | 'sending' | 'done';
}

interface EntrySnapshot {
  readonly entry: Entry;
  readonly status: WriteStatus;
  readonly phase: WriteOutcomePhase;
  readonly invalidInfo: VariableInfo | undefined;
  readonly pending: WriteValue | null;
  readonly lastOwnerId: number;
  readonly shownOwnerId: number | null;
  readonly problem: Reason | null;
}

interface Entry {
  readonly session: string;
  readonly epoch: number;
  readonly key: string;
  readonly ref: VariableRef;
  status: WriteStatus;
  /** Lossless per-variable write phase (`idle`, `sending`, `queued`, `applied`, `not-applied`, `unknown`). */
  phase: WriteOutcomePhase;
  /** Variable schema snapshot when `status` became `invalid`, used to clear stale errors on schema changes. */
  invalidInfo: VariableInfo | undefined;
  pending: WriteValue | null;
  sendingOwner: WriteOwner | null;
  pendingLatest: PendingLatestSlot | null;
  waitQueue: ExplicitAdmission[];
  unsettledOwners: Set<number>;
  lastOwnerId: number;
  shownOwnerId: number | null;
  problem: Reason | null;
}

const keyOf = (ref: VariableRef) => `${ref.peer}\u0000${ref.name}`;

const IDLE: WriteStatus = { kind: 'idle' };

/**
 * Single-authority write admission, per-key FIFO serialization, multi-key lexicographical reservation,
 * compound step-and-read exclusion seam, and per-run variable write state coordinator. One per GuiClient.
 */
export class VariableBinder {
  private entries = new Map<string, Entry>();
  private entriesKey: string | null = null;
  private nextEntrySeq = 0;
  private compoundOwner: symbol | null = null;
  private disposing = false;
  /** Per variable, the functions to call when the write status or compound block changes. */
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly compoundListeners = new Set<() => void>();
  /** Lookup table of the list (rebuilt when peers change). */
  private tableOf: VariablesState['peers'] | null = null;
  private table = new Map<string, Map<string, VariableInfo>>();
  private connectedPeers = new Set<string>();
  private readonly stops: (() => void)[] = [];

  constructor(readonly sources: BindingSources) {
    const reconcile = () => this.reconcileInvalid();
    const onLinkOrReadyChange = () => {
      this.reconcileInvalid();
      if (!this.disposing && !this.connected()) {
        this.cancelOfflineWaiting();
      }
    };
    this.stops.push(
      sources.variables.state.subscribe(reconcile),
      sources.ready.subscribe(onLinkOrReadyChange),
      sources.session.subscribe(reconcile),
    );
    if (sources.connectionState) {
      this.stops.push(sources.connectionState.subscribe(onLinkOrReadyChange));
    }
    if (sources.subscribeConnectionEpoch) {
      this.stops.push(sources.subscribeConnectionEpoch(() => this.onConnectionEpochChange()));
    }
  }

  /**
   * Cancels waiting unsent admissions on client close without removing internal store
   * subscriptions, so a raw `GuiClient` that later calls `connect()` keeps full reactivity.
   */
  dispose(): void {
    this.disposing = true;
    try {
      const hadCompound = this.compoundOwner !== null;
      this.compoundOwner = null;
      this.cancelAllWaitingAdmissions(
        new ActionError('closed', 'the client was closed before the write was sent', 'refused'),
        true,
      );
      if (hadCompound) {
        this.notifyCompoundChange();
      }
    } finally {
      this.disposing = false;
    }
  }

  /** Binds to a variable (ClientVariables.bind). */
  bind(ref: VariableRef, options: BindOptions = {}): VariableBinding {
    return new Binding(this, { peer: ref.peer, name: ref.name }, options);
  }

  // --- Compound Step Exclusion Seam (GuiClient-scoped) ----------------------------------------

  /** Whether a compound `stepAndRead` operation currently holds the client write exclusion gate. */
  isCompoundStepActive(): boolean {
    return this.compoundOwner !== null;
  }

  /**
   * Whether any normal write currently owns or is queued for HTTP admission (`sending`, `waitQueue`,
   * or unsent `pendingLatest`). Already-accepted `queued` apply-wait operations return `false`.
   */
  hasActiveNormalWriteAdmission(): boolean {
    if (this.syncEntries() === null) return false;
    for (const entry of this.entries.values()) {
      if (
        entry.sendingOwner !== null ||
        entry.waitQueue.length > 0 ||
        entry.pendingLatest !== null
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Acquires the GuiClient-scoped compound exclusion gate synchronously before any `await`.
   * Returns a unique ownership token on success, or `null` (0-HTTP local refusal) if another
   * compound step or any normal write admission/sending/unsent-latest is active.
   */
  beginCompoundStep(): symbol | null {
    this.syncEntries();
    if (this.compoundOwner !== null || this.hasActiveNormalWriteAdmission()) {
      return null;
    }
    const token = Symbol('compound-step');
    this.compoundOwner = token;
    this.reconcileInvalid();
    this.notifyCompoundChange();
    return token;
  }

  /**
   * Releases the compound exclusion gate iff `token` matches the current owner.
   * Never auto-pumps any writes on release.
   */
  endCompoundStep(token: symbol): boolean {
    if (this.compoundOwner !== token) return false;
    this.compoundOwner = null;
    this.notifyCompoundChange();
    return true;
  }

  /** Subscribes to compound exclusion state transitions. */
  onCompoundChange(listener: () => void): () => void {
    this.compoundListeners.add(listener);
    return () => {
      this.compoundListeners.delete(listener);
    };
  }

  private notifyCompoundChange(): void {
    callEach(this.compoundListeners, [], this.sources.onError);
    for (const set of [...this.listeners.values()]) {
      callEach(set, [], this.sources.onError);
    }
  }

  // --- Variable Metadata & Zero-Allocation Snapshot -------------------------------------------

  private lookUp(): void {
    const peers = this.sources.variables.state.get().peers;
    if (peers === this.tableOf) return;
    this.tableOf = peers;
    this.table = new Map();
    this.connectedPeers = new Set();
    for (const peer of peers) {
      this.table.set(peer.name, new Map(peer.variables.map((v) => [v.name, v])));
      if (peer.connected) this.connectedPeers.add(peer.name);
    }
  }

  /** Definition of the variable (undefined if it is not in the current run). */
  find(ref: VariableRef): VariableInfo | undefined {
    this.lookUp();
    return this.table.get(ref.peer)?.get(ref.name);
  }

  /** Whether that participant is connected to the Control Server now. */
  peerConnected(peer: string): boolean {
    this.lookUp();
    return this.connectedPeers.has(peer);
  }

  /** Whether the connection between the client and the GUI server is open and synced. */
  connected(): boolean {
    return (
      !this.disposing &&
      this.sources.ready.get() &&
      (this.sources.connectionState === undefined || this.sources.connectionState.get() === 'open')
    );
  }

  /** Default watch polling period configured on the client. */
  defaultWatchPeriodMs(): number | undefined {
    return this.sources.variables.defaultWatchPeriodMs?.();
  }

  /**
   * Why the variable cannot be written now (null if it can). Only the widget-independent reasons (Binding adds range
   * and value).
   */
  block(ref: VariableRef): WriteBlock | null {
    return writeBlock({
      info: this.find(ref),
      status: this.sources.variables.state.get().status,
      connected: this.connected(),
      beforeStart: isHolding(this.sources.session.get()),
      peerConnected: this.peerConnected(ref.peer),
      launcherRefuses: this.launcherReason() !== null,
      compoundStepActive: this.compoundOwner !== null,
    });
  }

  /**
   * Why the launcher does not take a write now (launcherAnswer of its last `state`; `unsupported` until a `state` says).
   * The client keeps no rule of its own about it.
   */
  launcherReason(): Reason | null {
    return launcherAnswer(this.sources.session.get()?.launcherState ?? null, 'write').reason;
  }

  /** Status of the last write to that variable in the current run. */
  status(ref: VariableRef): WriteStatus {
    return this.existingEntry(ref)?.status ?? IDLE;
  }

  /** Lossless per-variable write phase in the current run (`idle` when none). */
  phase(ref: VariableRef): WriteOutcomePhase {
    return this.existingEntry(ref)?.phase ?? 'idle';
  }

  /** The value sent whose result has not arrived yet (null if none). */
  pending(ref: VariableRef): WriteValue | null {
    return this.existingEntry(ref)?.pending ?? null;
  }

  /** Last write problem recorded for that variable in the current run (null if none). */
  problem(ref: VariableRef): Reason | null {
    return this.existingEntry(ref)?.problem ?? null;
  }

  /** Whether any write for this variable is queued for admission, sending, or awaiting ECU apply. */
  hasActiveWrite(ref: VariableRef): boolean {
    const entry = this.existingEntry(ref);
    if (!entry) return false;
    return (
      entry.sendingOwner !== null ||
      entry.waitQueue.length > 0 ||
      entry.pendingLatest !== null ||
      entry.unsettledOwners.size > 0
    );
  }

  /**
   * Pure, zero-subscription, side-effect-free snapshot of `BoundVariable` for `FrontVariable.get()`
   * and `watchVariables`. Does not open a `VariableWatch` or allocate a `Binding`.
   */
  snapshotFor(ref: VariableRef, reading?: VariableReading): BoundVariable {
    const variables = this.sources.variables.state.get();
    const info = this.find(ref);
    const condition = valueCondition({
      status: variables.status,
      known: info !== undefined,
      reading,
      connected: this.connected(),
      peerConnected: this.peerConnected(ref.peer),
      readFailing: variables.status === 'ready' && variables.reason !== null,
      awaitingRefresh: this.sources.variables.isStale(ref),
      pauseStopPoint: pauseStopPointOf(this.sources.session.get()),
    });
    const pending = this.pending(ref);
    const block = this.block(ref);
    return {
      ref,
      info,
      availability: variables.availability.get(ref.peer)?.get(ref.name) ?? 'unknown',
      reading,
      condition,
      block,
      launcherReason: block === 'launcher' ? this.launcherReason() : null,
      writeStatus: this.status(ref),
      pending,
    };
  }

  /** Records a wait-only problem (e.g. `queued.applied({ signal })` abort) while the operation stays queued. */
  recordWaitProblem(ref: VariableRef, session: string, runEpoch: number, reason: Reason): void {
    if (this.syncEntries() !== session || this.sources.variables.runEpoch() !== runEpoch) return;
    const entry = this.existingEntry(ref);
    if (!entry || entry.unsettledOwners.size === 0) return;
    entry.problem = reason;
    this.changed(entry);
  }

  /** Called when the write status of that variable changes. Call the returned function to stop. */
  onChange(ref: VariableRef, listener: () => void): () => void {
    const key = keyOf(ref);
    const set = this.listeners.get(key) ?? new Set<() => void>();
    this.listeners.set(key, set);
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(key) === set) this.listeners.delete(key);
    };
  }

  private changed(entry: Entry): void {
    const set = this.listeners.get(entry.key);
    if (set) callEach(set, [], this.sources.onError);
  }

  // --- Normal Write Entry 1: Latest-Value Write (`bind.write` / `writeLatest`) ----------------

  /**
   * Writes latest value (`void`). Does nothing when write-blocked (including during compound step).
   * If a write is currently sending or explicit writes are waiting on this key, holds only the latest
   * unsent value with monotonic `entrySeq` so explicit writes stay strictly ordered.
   */
  write(ref: VariableRef, value: WriteValue): void {
    if (this.disposing || this.compoundOwner !== null) return;
    if (this.block(ref) !== null) return;
    const entry = this.entry(ref);
    if (!entry) return;
    const entrySeq = ++this.nextEntrySeq;
    if (entry.sendingOwner !== null || entry.waitQueue.length > 0) {
      entry.pendingLatest = { entrySeq, value };
      entry.pending = value;
      entry.lastOwnerId = entrySeq;
      entry.invalidInfo = undefined;
      entry.problem = null;
      if (entry.sendingOwner?.kind === 'latest') {
        entry.shownOwnerId = entry.sendingOwner.ownerId;
        entry.status = { kind: 'sending' };
        entry.phase = 'sending';
      }
      this.changed(entry);
      return;
    }
    this.sendLatest(entry, value, entrySeq);
  }

  // --- Normal Write Entry 2: Explicit Single / Multi-Key Promise Write ------------------------

  /**
   * Routes an explicit single-key or multi-key atomic batch write through the single `VariableBinder`
   * coordinator with monotonic `entrySeq`, lexicographical multi-key atomic reservation, superseding
   * of older unsent `pendingLatest`, and synchronous Unified Pre-Transport Final Gating.
   */
  enqueueExplicit(
    grouped: Record<string, Record<string, WriteValue>>,
    options: BinderEnqueueOptions,
  ): Promise<InternalQueuedOperation> {
    if (this.disposing) {
      return Promise.reject(
        new ActionError('closed', 'the client was closed before the write was sent', 'refused'),
      );
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
      );
    }
    const earlyGate = options.checkGate();
    if (earlyGate) return Promise.reject(earlyGate);
    if (this.compoundOwner !== null) {
      return Promise.reject(new ActionError('step-in-progress', COMPOUND_BLOCK_MESSAGE, 'refused'));
    }

    const session = this.syncEntries();
    const runEpoch = this.sources.variables.runEpoch();
    const pinnedTarget = options.pinnedTarget
      ? { instance: options.pinnedTarget.instance, run_id: options.pinnedTarget.run_id }
      : null;

    if (
      pinnedTarget !== null &&
      this.sources.currentTarget &&
      !sameRunTarget(pinnedTarget, this.sources.currentTarget())
    ) {
      return Promise.reject(
        new ActionError(
          'session-changed',
          'the target run changed before the write was sent',
          'refused',
        ),
      );
    }
    if (session === null) {
      return Promise.reject(
        new ActionError('not-running', 'there is no run to write to', 'refused'),
      );
    }
    if (pinnedTarget !== null && pinnedTarget.run_id !== session) {
      return Promise.reject(
        new ActionError(
          'session-changed',
          'the target run changed before the write was sent',
          'refused',
        ),
      );
    }

    const refsByKey = new Map<string, VariableRef>();
    const valuesByKey = new Map<string, WriteValue>();
    const wirePeerKeys = new Map<string, readonly string[]>();
    for (const [peer, peerWrites] of Object.entries(grouped)) {
      const peerWireNames = Object.keys(peerWrites);
      wirePeerKeys.set(peer, peerWireNames);
      for (const name of peerWireNames) {
        const value = peerWrites[name]!;
        const ref: VariableRef = { peer, name };
        const key = keyOf(ref);
        refsByKey.set(key, ref);
        valuesByKey.set(key, value);
      }
    }
    // Lexicographical sort guarantees deadlock-free multi-key atomic reservation.
    const keys = [...refsByKey.keys()].sort();
    const ownerId = ++this.nextEntrySeq;

    return new Promise<InternalQueuedOperation>((resolve, reject) => {
      const admission: ExplicitAdmission = {
        ownerId,
        keys,
        refsByKey,
        valuesByKey,
        grouped,
        wirePeerKeys,
        session,
        runEpoch,
        pinnedTarget,
        writeOptions: options.writeOptions,
        deadline: options.deadline,
        signal: options.signal,
        checkGate: options.checkGate,
        toActionError: options.toActionError,
        silentView: options.silentView === true,
        resolve,
        reject,
        onAbort: null,
        waitTimer: undefined,
        state: 'waiting',
      };

      const entries: Entry[] = [];
      const reconciledEntries: Entry[] = [];
      for (const key of keys) {
        const entry = this.entry(refsByKey.get(key)!);
        if (!entry) {
          reject(new ActionError('not-running', 'there is no run to write to', 'refused'));
          return;
        }
        // Newer explicit write supersedes any older unsent latest value on the same key.
        if (entry.pendingLatest !== null && entry.pendingLatest.entrySeq < ownerId) {
          const oldSeq = entry.pendingLatest.entrySeq;
          entry.pendingLatest = null;
          if (entry.lastOwnerId === oldSeq) {
            entry.pending = null;
            reconciledEntries.push(entry);
          }
        }
        entry.waitQueue.push(admission);
        entries.push(entry);
      }

      if (options.signal) {
        const onAbort = () => {
          this.cancelWaitingAdmission(
            admission,
            new ActionError('aborted', 'the write was aborted before it was sent', 'refused'),
          );
        };
        admission.onAbort = onAbort;
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      const started = this.tryStartAdmission(admission);
      if (!started) {
        if (admission.state === 'waiting' && admission.deadline !== undefined) {
          const delayMs = Math.min(TIMER_MAX_MS, Math.max(1, admission.deadline - Date.now()));
          admission.waitTimer = setTimeout(() => {
            this.cancelWaitingAdmission(
              admission,
              new ActionError('timeout', 'the write timed out before it was sent', 'refused'),
            );
          }, delayMs);
          (admission.waitTimer as { unref?: () => void }).unref?.();
        }
        const toNotify = admission.silentView ? reconciledEntries : entries;
        for (const entry of toNotify) {
          this.changed(entry);
        }
      }
    });
  }

  private detachAdmissionAbort(admission: ExplicitAdmission): void {
    if (admission.waitTimer !== undefined) {
      clearTimeout(admission.waitTimer);
      admission.waitTimer = undefined;
    }
    if (admission.onAbort && admission.signal) {
      try {
        admission.signal.removeEventListener('abort', admission.onAbort);
      } catch {
        // Ignore removeEventListener errors during cleanup.
      }
      admission.onAbort = null;
    }
  }

  private removeAdmissionFromWaitQueues(admission: ExplicitAdmission): Entry[] {
    const affected: Entry[] = [];
    for (const key of admission.keys) {
      const entry = this.entries.get(key);
      if (!entry) continue;
      const idx = entry.waitQueue.indexOf(admission);
      if (idx >= 0) {
        entry.waitQueue.splice(idx, 1);
        affected.push(entry);
      }
    }
    return affected;
  }

  private cancelWaitingAdmission(admission: ExplicitAdmission, error: ActionError): void {
    if (admission.state !== 'waiting') return;
    admission.state = 'done';
    this.detachAdmissionAbort(admission);
    const affected = this.removeAdmissionFromWaitQueues(admission);
    for (const entry of affected) {
      this.pruneIfIdle(entry);
    }
    for (const entry of affected) {
      this.changed(entry);
    }
    for (const entry of affected) {
      if (this.entries.get(entry.key) === entry) {
        this.scheduleKey(entry);
      }
    }
    admission.reject(error);
  }

  private cancelAllWaitingAdmissions(error: ActionError, clearPendingLatest = false): void {
    const seen = new Set<ExplicitAdmission>();
    const affected = new Set<Entry>();
    for (const entry of this.entries.values()) {
      for (const admission of entry.waitQueue) {
        if (admission.state === 'waiting') seen.add(admission);
      }
    }
    // Pass 1: atomically detach waiting admissions and reconcile pendingLatest before any subscriber or rejection runs.
    for (const admission of seen) {
      admission.state = 'done';
      this.detachAdmissionAbort(admission);
      for (const key of admission.keys) {
        const entry = this.entries.get(key);
        if (!entry) continue;
        const idx = entry.waitQueue.indexOf(admission);
        if (idx >= 0) {
          entry.waitQueue.splice(idx, 1);
          affected.add(entry);
        }
      }
    }
    if (clearPendingLatest) {
      for (const entry of this.entries.values()) {
        if (entry.pendingLatest !== null) {
          const clearedSeq = entry.pendingLatest.entrySeq;
          entry.pendingLatest = null;
          if (entry.sendingOwner === null) {
            entry.pending = null;
            entry.shownOwnerId = null;
            entry.status = { kind: 'dropped', message: DROPPED_MESSAGE };
            entry.phase = 'not-applied';
            entry.invalidInfo = undefined;
            affected.add(entry);
          } else if (entry.lastOwnerId === clearedSeq) {
            entry.pending = null;
            affected.add(entry);
          }
        }
      }
    }
    for (const entry of affected) {
      this.pruneIfIdle(entry);
    }
    // Pass 2: notify subscribers on affected keys in a single atomic pass.
    for (const entry of affected) {
      this.changed(entry);
    }
    // Pass 3: reject cancelled admissions.
    for (const admission of seen) {
      admission.reject(error);
    }
  }

  private canStartAdmission(admission: ExplicitAdmission): boolean {
    if (admission.state !== 'waiting') return false;
    for (const key of admission.keys) {
      const entry = this.entries.get(key);
      if (!entry) return false;
      if (entry.sendingOwner !== null) return false;
      if (entry.waitQueue[0] !== admission) return false;
      if (entry.pendingLatest !== null && entry.pendingLatest.entrySeq < admission.ownerId) {
        return false;
      }
    }
    return true;
  }

  private tryStartAdmission(admission: ExplicitAdmission): boolean {
    if (!this.canStartAdmission(admission)) return false;
    this.startExplicitAdmission(admission);
    return true;
  }

  private scheduleKey(entry: Entry): void {
    if (this.entries.get(entry.key) !== entry) return;
    if (entry.sendingOwner !== null) return;

    const nextExplicit = entry.waitQueue[0] ?? null;
    const nextLatest = entry.pendingLatest;

    if (nextExplicit && (!nextLatest || nextExplicit.ownerId < nextLatest.entrySeq)) {
      this.tryStartAdmission(nextExplicit);
      return;
    }

    if (nextLatest) {
      entry.pendingLatest = null;
      const sameRun =
        this.sources.variables.state.get().session === entry.session &&
        this.sources.variables.runEpoch() === entry.epoch;
      if (sameRun && this.compoundOwner === null && this.block(entry.ref) === null) {
        this.sendLatest(entry, nextLatest.value, nextLatest.entrySeq);
        return;
      }
      entry.pending = null;
      entry.shownOwnerId = null;
      entry.status = { kind: 'dropped', message: DROPPED_MESSAGE };
      entry.phase = 'not-applied';
      entry.invalidInfo = undefined;
      this.changed(entry);
      // If an explicit waiter is still queued behind the dropped latest, try starting it.
      if (entry.waitQueue[0]) {
        this.tryStartAdmission(entry.waitQueue[0]);
      }
      return;
    }

    this.pruneIfIdle(entry);
  }

  /**
   * Unified Pre-Transport Final Gate: executed synchronously AFTER all awaits and AFTER all
   * synchronous subscriber notifications (`sending` view broadcast), immediately before `http(...)`.
   */
  private evaluateFinalGate(
    checkGate: () => ActionError | null,
    signal: AbortSignal | undefined,
    pinnedTarget: RunTarget | null,
    expectedSession: string,
    expectedRunEpoch: number,
    expectedLinkEpoch: number,
    deadline?: number,
  ): ActionError | null {
    if (signal?.aborted) {
      return new ActionError('aborted', 'the write was aborted before it was sent', 'refused');
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      return new ActionError('timeout', 'the write timed out before it was sent', 'refused');
    }
    const callerErr = checkGate();
    if (
      callerErr &&
      (callerErr.code === 'closed' ||
        callerErr.code === 'rejected' ||
        callerErr.code === 'incompatible' ||
        callerErr.code === 'aborted')
    ) {
      return callerErr;
    }
    if (this.disposing) {
      return new ActionError(
        'closed',
        'the client was closed before the write was sent',
        'refused',
      );
    }
    if (this.sources.rejected?.get()) {
      return (
        callerErr ??
        new ActionError('rejected', 'the server rejected the WebSocket authentication', 'refused')
      );
    }
    const incompatibleMsg = this.sources.incompatible?.get() ?? null;
    if (incompatibleMsg !== null) {
      return callerErr ?? new ActionError('incompatible', incompatibleMsg, 'refused');
    }
    if (
      pinnedTarget !== null &&
      this.sources.currentTarget &&
      !sameRunTarget(pinnedTarget, this.sources.currentTarget())
    ) {
      return new ActionError(
        'session-changed',
        'the target run changed before the write was sent',
        'refused',
      );
    }
    if (
      this.sources.variables.state.get().session !== expectedSession ||
      this.sources.variables.runEpoch() !== expectedRunEpoch
    ) {
      return new ActionError(
        'session-changed',
        'the target run changed before the write was sent',
        'refused',
      );
    }
    if (callerErr) return callerErr;
    if (this.sources.connectionEpoch() !== expectedLinkEpoch || !this.connected()) {
      return new ActionError('offline', 'the connection to the GUI server is down', 'refused');
    }
    if (this.compoundOwner !== null) {
      return new ActionError('step-in-progress', COMPOUND_BLOCK_MESSAGE, 'refused');
    }
    return null;
  }

  private startExplicitAdmission(admission: ExplicitAdmission): void {
    // Check if stale before touching display state.
    if (
      this.syncEntries() !== admission.session ||
      this.sources.variables.runEpoch() !== admission.runEpoch
    ) {
      this.cancelWaitingAdmission(
        admission,
        new ActionError(
          'session-changed',
          'the target run changed before the write was sent',
          'refused',
        ),
      );
      return;
    }

    const preNotifyGate = this.evaluateFinalGate(
      admission.checkGate,
      admission.signal,
      admission.pinnedTarget,
      admission.session,
      admission.runEpoch,
      this.sources.connectionEpoch(),
      admission.deadline,
    );
    if (preNotifyGate) {
      this.cancelWaitingAdmission(admission, preNotifyGate);
      return;
    }

    const entries: Entry[] = [];
    for (const key of admission.keys) {
      const entry = this.entries.get(key);
      if (!entry) {
        this.cancelWaitingAdmission(
          admission,
          new ActionError(
            'session-changed',
            'the target run changed before the write was sent',
            'refused',
          ),
        );
        return;
      }
      entries.push(entry);
    }

    // Pop admission from head of every key atomically.
    for (const entry of entries) {
      const idx = entry.waitQueue.indexOf(admission);
      if (idx >= 0) entry.waitQueue.splice(idx, 1);
    }
    admission.state = 'sending';

    const owner: WriteOwner = {
      ownerId: admission.ownerId,
      kind: 'explicit',
      keys: admission.keys,
      session: admission.session,
      runEpoch: admission.runEpoch,
    };

    const snapshots: EntrySnapshot[] = entries.map((entry) => ({
      entry,
      status: entry.status,
      phase: entry.phase,
      invalidInfo: entry.invalidInfo,
      pending: entry.pending,
      lastOwnerId: entry.lastOwnerId,
      shownOwnerId: entry.shownOwnerId,
      problem: entry.problem,
    }));

    const sendLinkEpoch = this.sources.connectionEpoch();

    for (const entry of entries) {
      entry.sendingOwner = owner;
      if (!admission.silentView) {
        entry.status = { kind: 'sending' };
        entry.phase = 'sending';
        entry.invalidInfo = undefined;
        entry.pending = admission.valuesByKey.get(entry.key)!;
        entry.lastOwnerId = owner.ownerId;
        entry.shownOwnerId = owner.ownerId;
        entry.problem = null;
      }
    }

    // Broadcast `sending` synchronously; subscribers may re-entrantly close, abort, or switch runs.
    if (!admission.silentView) {
      for (const entry of entries) {
        this.changed(entry);
      }
    }

    // Unified Pre-Transport Final Gate: zero re-entry points between this check and transport().
    const finalGateError = this.evaluateFinalGate(
      admission.checkGate,
      admission.signal,
      admission.pinnedTarget,
      admission.session,
      admission.runEpoch,
      sendLinkEpoch,
      admission.deadline,
    );
    if (finalGateError) {
      this.detachAdmissionAbort(admission);
      admission.state = 'done';
      // Pass 1: atomically release sendingOwner and restore state on ALL keys before any subscriber runs.
      const sameRunEntries: Entry[] = [];
      for (const snap of snapshots) {
        const { entry } = snap;
        if (entry.sendingOwner === owner) entry.sendingOwner = null;
        if (entry.shownOwnerId === owner.ownerId) {
          entry.status = snap.status;
          entry.phase = snap.phase;
          entry.invalidInfo = snap.invalidInfo;
          entry.problem = snap.problem;
          entry.shownOwnerId = snap.shownOwnerId;
        }
        if (entry.lastOwnerId === owner.ownerId) {
          entry.pending = snap.pending;
          entry.lastOwnerId = snap.lastOwnerId;
        }
        if (this.entries.get(entry.key) === entry) {
          this.pruneIfIdle(entry);
          sameRunEntries.push(entry);
        }
      }
      // Pass 2: notify subscribers on all affected keys.
      for (const entry of sameRunEntries) {
        this.changed(entry);
      }
      // Pass 3: schedule next waiters/latest writes on all affected keys.
      for (const entry of sameRunEntries) {
        if (this.entries.get(entry.key) === entry) {
          this.scheduleKey(entry);
        }
      }
      admission.reject(finalGateError);
      return;
    }

    this.detachAdmissionAbort(admission);

    const lowOpts: WriteOptions = {
      ...(admission.writeOptions ?? {}),
      ...(admission.pinnedTarget ? { instance: admission.pinnedTarget.instance } : {}),
    };
    const httpTimeoutMs =
      admission.deadline !== undefined ? Math.max(1, admission.deadline - Date.now()) : undefined;

    const applyOperationToEntry = (entry: Entry, operation: OperationView) => {
      const peerResult = Object.hasOwn(operation.peers, entry.ref.peer)
        ? operation.peers[entry.ref.peer]
        : undefined;
      const itemPhase = settleItemPhase(
        operation,
        entry.ref.peer,
        entry.ref.name,
        admission.wirePeerKeys,
      );
      if (itemPhase === 'applied') {
        if (entry.shownOwnerId === owner.ownerId) {
          entry.problem = null;
          entry.status = { kind: 'applied', atMs: peerResult?.appliedAtMs ?? null };
          entry.phase = 'applied';
        }
        return;
      }
      const code =
        peerResult && peerResult.state !== 'applied' ? peerResult.state : operation.state;
      const message = peerResult?.reason ?? 'write operation did not apply';
      if (this.canWriteFailureProblem(entry, owner.ownerId)) {
        entry.problem = { code, message };
      }
      if (entry.shownOwnerId === owner.ownerId) {
        entry.status = { kind: 'failed', message, code };
        entry.phase = itemPhase;
      }
    };

    const handleSettled = (outcome: OperationView | WriteError) => {
      const failure =
        outcome instanceof WriteError && admission.toActionError
          ? admission.toActionError(outcome)
          : null;
      const toNotify: Entry[] = [];
      for (const entry of entries) {
        entry.unsettledOwners.delete(owner.ownerId);
        const sameRun = this.entries.get(entry.key) === entry;
        if (outcome instanceof WriteError) {
          if (entry.lastOwnerId === owner.ownerId) entry.pending = null;
          if (sameRun) {
            if (outcome.kind === 'failed' && outcome.operation !== null) {
              applyOperationToEntry(entry, outcome.operation);
            } else {
              if (this.canWriteFailureProblem(entry, owner.ownerId)) {
                entry.problem = failure
                  ? { code: failure.code, message: failure.message }
                  : { code: outcome.code ?? outcome.kind, message: outcome.message };
              }
              if (entry.shownOwnerId === owner.ownerId) {
                entry.status = {
                  kind: outcome.kind,
                  message: outcome.message,
                  code: outcome.code,
                };
                entry.phase = outcome.kind === 'refused' ? 'not-applied' : 'unknown';
              }
            }
            toNotify.push(entry);
          }
        } else {
          if (entry.lastOwnerId === owner.ownerId) entry.pending = null;
          if (sameRun) {
            applyOperationToEntry(entry, outcome);
            toNotify.push(entry);
          }
        }
      }
      for (const entry of toNotify) {
        this.changed(entry);
      }
    };

    let queuedSynced = false;
    const onQueuedSync = (seq: number, queued: InternalQueuedOperation) => {
      if (queuedSynced) return;
      queuedSynced = true;
      admission.state = 'done';
      let settledSynchronously = false;
      for (const entry of entries) {
        if (entry.sendingOwner === owner) entry.sendingOwner = null;
        if (!admission.silentView) {
          entry.unsettledOwners.add(owner.ownerId);
        }
      }
      if (!admission.silentView && typeof queued[ON_SETTLED] === 'function') {
        queued[ON_SETTLED]((outcome) => {
          settledSynchronously = true;
          handleSettled(outcome);
        });
      }
      if (!admission.silentView && !settledSynchronously) {
        const queuedNotify: Entry[] = [];
        for (const entry of entries) {
          if (this.entries.get(entry.key) === entry && entry.shownOwnerId === owner.ownerId) {
            entry.status = {
              kind: 'queued',
              seq,
              value: admission.valuesByKey.get(entry.key)!,
            };
            entry.phase = 'queued';
            queuedNotify.push(entry);
          }
        }
        for (const entry of queuedNotify) {
          this.changed(entry);
        }
      }
      for (const entry of entries) {
        if (this.entries.get(entry.key) === entry) {
          this.scheduleKey(entry);
        }
      }
      admission.resolve(queued);
    };

    const requestPromise: Promise<InternalQueuedOperation> = this.sources.variables
      .enqueueWithSyncHook
      ? this.sources.variables.enqueueWithSyncHook(
          admission.grouped,
          lowOpts,
          onQueuedSync,
          httpTimeoutMs,
        )
      : (this.sources.variables.enqueue(
          admission.grouped,
          lowOpts,
        ) as Promise<InternalQueuedOperation>);

    requestPromise.then(
      (queued) => {
        if (!queuedSynced) onQueuedSync(queued.seq, queued);
      },
      (error: unknown) => {
        admission.state = 'done';
        const failure =
          !admission.silentView && admission.toActionError ? admission.toActionError(error) : null;
        // Pass 1: atomically release sendingOwner and update view state on ALL keys before any subscriber runs.
        const sameRunEntries: Entry[] = [];
        for (const entry of entries) {
          if (entry.sendingOwner === owner) entry.sendingOwner = null;
          if (!admission.silentView && entry.lastOwnerId === owner.ownerId) entry.pending = null;
          if (this.entries.get(entry.key) === entry) {
            if (!admission.silentView) {
              if (
                error instanceof WriteError &&
                error.kind === 'failed' &&
                error.operation !== null
              ) {
                applyOperationToEntry(entry, error.operation);
              } else if (error instanceof WriteError) {
                if (this.canWriteFailureProblem(entry, owner.ownerId)) {
                  entry.problem = failure
                    ? { code: failure.code, message: failure.message }
                    : { code: error.code ?? error.kind, message: error.message };
                }
                if (entry.shownOwnerId === owner.ownerId) {
                  entry.status = { kind: error.kind, message: error.message, code: error.code };
                  entry.phase = error.kind === 'refused' ? 'not-applied' : 'unknown';
                }
              } else if (failure) {
                if (this.canWriteFailureProblem(entry, owner.ownerId)) {
                  entry.problem = { code: failure.code, message: failure.message };
                }
                if (entry.shownOwnerId === owner.ownerId) {
                  entry.status = {
                    kind: failure.outcome === 'unknown' ? 'no-answer' : 'refused',
                    message: failure.message,
                    code: failure.code,
                  };
                  entry.phase = failure.outcome === 'unknown' ? 'unknown' : 'not-applied';
                }
              }
            }
            sameRunEntries.push(entry);
          }
        }
        // Pass 2: notify subscribers on all affected keys.
        if (!admission.silentView) {
          for (const entry of sameRunEntries) {
            this.changed(entry);
          }
        }
        // Pass 3: schedule next waiters/latest writes on all affected keys.
        for (const entry of sameRunEntries) {
          if (this.entries.get(entry.key) === entry) {
            this.scheduleKey(entry);
          }
        }
        admission.reject(error);
      },
    );
  }

  /**
   * Shows an error the widget found before sending (not a number, out of range and so on) as the write status. Leaves
   * alone the write being sent, the write waiting for its result and the next value held. Ignored when write-blocked.
   */
  reject(ref: VariableRef, message: string): void {
    if (this.block(ref) !== null) return;
    const entry = this.entry(ref);
    if (!entry) return;
    entry.shownOwnerId = null;
    entry.status = { kind: 'invalid', message };
    entry.phase = 'not-applied';
    entry.invalidInfo = this.find(ref);
    this.changed(entry);
  }

  /**
   * Clears a client-side `invalid` status back to `idle`. Never clears server/transport errors or
   * in-flight write tracking (`sending`, `queued`, `pending`).
   */
  clearInvalid(ref: VariableRef): void {
    const entry = this.existingEntry(ref);
    if (!entry || entry.status.kind !== 'invalid') return;
    entry.status = IDLE;
    entry.phase = 'idle';
    entry.invalidInfo = undefined;
    this.pruneIfIdle(entry);
    this.changed(entry);
  }

  private canWriteFailureProblem(entry: Entry, ownerId: number): boolean {
    if (entry.shownOwnerId === ownerId || entry.shownOwnerId === null) return true;
    if (entry.shownOwnerId < ownerId) return true;
    return (
      entry.unsettledOwners.has(entry.shownOwnerId) ||
      entry.sendingOwner?.ownerId === entry.shownOwnerId
    );
  }

  private cancelOfflineWaiting(): void {
    this.cancelAllWaitingAdmissions(
      new ActionError('offline', 'the connection to the GUI server is down', 'refused'),
      true,
    );
  }

  private onConnectionEpochChange(): void {
    if (!this.disposing && !this.connected()) {
      this.cancelOfflineWaiting();
    }
  }

  private syncEntries(): string | null {
    const session = this.sources.variables.state.get().session;
    const epoch = this.sources.variables.runEpoch();
    const entryKey = session === null ? null : `${epoch}:${session}`;
    if (entryKey !== this.entriesKey) {
      this.cancelAllWaitingAdmissions(
        new ActionError(
          'session-changed',
          'the target run changed before the write was sent',
          'refused',
        ),
      );
      this.entries = new Map();
      this.entriesKey = entryKey;
    }
    return session;
  }

  /**
   * Clears any client-side `invalid` status whose variable is now write-blocked (shared
   * variable-wide block, excluding widget-local `no-range`/`no-value`) or whose editable schema
   * changed since `reject()` ran, even when no `Binding` is currently mounted for that variable.
   */
  private reconcileInvalid(): void {
    if (this.syncEntries() === null || this.entries.size === 0) return;
    const cleared: Entry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.status.kind !== 'invalid') continue;
      if (
        this.block(entry.ref) !== null ||
        !sameEditableSchema(entry.invalidInfo, this.find(entry.ref))
      ) {
        entry.status = IDLE;
        entry.phase = 'idle';
        entry.invalidInfo = undefined;
        this.pruneIfIdle(entry);
        cleared.push(entry);
      }
    }
    for (const entry of cleared) this.changed(entry);
  }

  private existingEntry(ref: VariableRef): Entry | undefined {
    if (this.syncEntries() === null) return undefined;
    return this.entries.get(keyOf(ref));
  }

  private pruneIfIdle(entry: Entry): void {
    if (
      entry.status === IDLE &&
      entry.phase === 'idle' &&
      entry.pending === null &&
      entry.sendingOwner === null &&
      entry.pendingLatest === null &&
      entry.waitQueue.length === 0 &&
      entry.unsettledOwners.size === 0 &&
      entry.problem === null &&
      this.entries.get(entry.key) === entry
    ) {
      this.entries.delete(entry.key);
    }
  }

  /**
   * Status of that variable in the current run (undefined without a run). When the run changes, the previous run's
   * statuses are dropped.
   */
  private entry(ref: VariableRef): Entry | undefined {
    const session = this.syncEntries();
    if (session === null) return undefined;
    const epoch = this.sources.variables.runEpoch();
    const key = keyOf(ref);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        session,
        epoch,
        key,
        ref: { peer: ref.peer, name: ref.name },
        status: IDLE,
        phase: 'idle',
        invalidInfo: undefined,
        pending: null,
        sendingOwner: null,
        pendingLatest: null,
        waitQueue: [],
        unsettledOwners: new Set(),
        lastOwnerId: 0,
        shownOwnerId: null,
        problem: null,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private sendLatest(entry: Entry, value: WriteValue, ownerId: number): void {
    const linkEpoch = this.sources.connectionEpoch();
    const pinnedTarget = this.sources.currentTarget?.() ?? null;
    const targetCopy = pinnedTarget
      ? { instance: pinnedTarget.instance, run_id: pinnedTarget.run_id }
      : null;
    const owner: WriteOwner = {
      ownerId,
      kind: 'latest',
      keys: [entry.key],
      session: entry.session,
      runEpoch: entry.epoch,
    };
    const { peer, name } = entry.ref;
    const singleWirePeerKeys = new Map<string, readonly string[]>([[peer, [name]]]);
    entry.sendingOwner = owner;
    entry.lastOwnerId = ownerId;
    entry.shownOwnerId = ownerId;
    entry.status = { kind: 'sending' };
    entry.phase = 'sending';
    entry.invalidInfo = undefined;
    entry.problem = null;
    entry.pending = value;

    const finishSettled = (
      status: WriteStatus,
      phase: WriteOutcomePhase,
      clearProblem: boolean,
      problem: Reason | null,
    ) => {
      entry.unsettledOwners.delete(ownerId);
      let clearedPendingSeq: number | null = null;
      if (entry.sendingOwner === owner) {
        entry.sendingOwner = null;
        if (
          entry.pendingLatest !== null &&
          (entry.waitQueue.length === 0 ||
            entry.pendingLatest.entrySeq < entry.waitQueue[0].ownerId)
        ) {
          clearedPendingSeq = entry.pendingLatest.entrySeq;
          entry.pendingLatest = null;
        }
      }
      if (
        (entry.lastOwnerId === ownerId || entry.lastOwnerId === clearedPendingSeq) &&
        entry.pendingLatest === null
      ) {
        entry.pending = null;
      }
      if (this.entries.get(entry.key) === entry) {
        if (clearProblem) {
          if (entry.shownOwnerId === ownerId) entry.problem = null;
        } else if (problem && this.canWriteFailureProblem(entry, ownerId)) {
          entry.problem = problem;
        }
        if (entry.shownOwnerId === ownerId) {
          entry.status = status;
          entry.phase = phase;
        }
        this.changed(entry);
        this.scheduleKey(entry);
      }
    };

    // A synchronous subscriber can close the client, drop the WS, start a compound step, or switch runs.
    this.changed(entry);
    if (
      this.sources.connectionEpoch() !== linkEpoch ||
      (this.sources.connectionState !== undefined &&
        this.sources.connectionState.get() !== 'open') ||
      !this.sources.ready.get() ||
      this.sources.rejected?.get() ||
      (this.sources.incompatible?.get() ?? null) !== null ||
      (targetCopy !== null &&
        this.sources.currentTarget &&
        !sameRunTarget(targetCopy, this.sources.currentTarget())) ||
      this.sources.session.get()?.id !== entry.session ||
      this.sources.variables.state.get().session !== entry.session ||
      this.sources.variables.runEpoch() !== entry.epoch ||
      this.compoundOwner !== null ||
      this.block(entry.ref) !== null
    ) {
      finishSettled({ kind: 'dropped', message: DROPPED_MESSAGE }, 'not-applied', false, null);
      return;
    }

    const onSettledOutcome = (outcome: OperationView | WriteError) => {
      if (outcome instanceof WriteError) {
        if (outcome.kind === 'failed' && outcome.operation !== null) {
          const itemPhase = settleItemPhase(outcome.operation, peer, name, singleWirePeerKeys);
          const peerResult = Object.hasOwn(outcome.operation.peers, peer)
            ? outcome.operation.peers[peer]
            : undefined;
          if (itemPhase === 'applied') {
            finishSettled(
              { kind: 'applied', atMs: peerResult?.appliedAtMs ?? null },
              'applied',
              true,
              null,
            );
            return;
          }
          finishSettled(
            { kind: outcome.kind, message: outcome.message, code: outcome.code },
            itemPhase,
            false,
            { code: outcome.code ?? outcome.kind, message: outcome.message },
          );
          return;
        }
        finishSettled(
          { kind: outcome.kind, message: outcome.message, code: outcome.code },
          outcome.kind === 'refused' ? 'not-applied' : 'unknown',
          false,
          { code: outcome.code ?? outcome.kind, message: outcome.message },
        );
      } else {
        const peerResult = Object.hasOwn(outcome.peers, peer) ? outcome.peers[peer] : undefined;
        const itemPhase = settleItemPhase(outcome, peer, name, singleWirePeerKeys);
        if (itemPhase === 'applied') {
          finishSettled(
            { kind: 'applied', atMs: peerResult?.appliedAtMs ?? null },
            'applied',
            true,
            null,
          );
        } else {
          const failed = failedWriteError(outcome);
          finishSettled(
            { kind: failed.kind, message: failed.message, code: failed.code },
            itemPhase,
            false,
            { code: failed.code ?? failed.kind, message: failed.message },
          );
        }
      }
    };

    let acceptedSynced = false;
    const onQueuedSync = (seq: number, queued: InternalQueuedOperation) => {
      if (acceptedSynced) return;
      acceptedSynced = true;
      if (entry.sendingOwner !== owner) return;
      entry.sendingOwner = null;
      entry.unsettledOwners.add(ownerId);

      let settledSynchronously = false;
      if (typeof queued[ON_SETTLED] === 'function') {
        queued[ON_SETTLED]((outcome) => {
          settledSynchronously = true;
          onSettledOutcome(outcome);
        });
      }

      if (this.entries.get(entry.key) !== entry) return;

      const hasNext = entry.waitQueue.length > 0 || entry.pendingLatest !== null;
      if (!hasNext) {
        if (!settledSynchronously && entry.shownOwnerId === ownerId) {
          entry.status = { kind: 'queued', seq, value };
          entry.phase = 'queued';
          this.changed(entry);
        }
        return;
      }
      this.scheduleKey(entry);
    };

    const lowOpts: WriteOptions | undefined = targetCopy
      ? { instance: targetCopy.instance }
      : undefined;
    const requestPromise: Promise<InternalQueuedOperation> = this.sources.variables
      .enqueueWithSyncHook
      ? this.sources.variables.enqueueWithSyncHook(
          { [peer]: { [name]: value } },
          lowOpts,
          onQueuedSync,
        )
      : (this.sources.variables.enqueue(
          { [peer]: { [name]: value } },
          lowOpts,
        ) as Promise<InternalQueuedOperation>);

    requestPromise.then(
      (queued) => {
        if (!acceptedSynced) onQueuedSync(queued.seq, queued);
      },
      (error: unknown) => {
        if (error instanceof WriteError) {
          onSettledOutcome(error);
        } else {
          const message = String(error);
          finishSettled({ kind: 'no-answer', message, code: null }, 'unknown', false, {
            code: 'no-answer',
            message,
          });
        }
      },
    );
  }
}

function sameBound(a: BoundVariable, b: BoundVariable): boolean {
  return (
    a.info === b.info &&
    a.availability === b.availability &&
    a.reading === b.reading &&
    a.block === b.block &&
    a.launcherReason?.code === b.launcherReason?.code &&
    a.launcherReason?.message === b.launcherReason?.message &&
    a.writeStatus === b.writeStatus &&
    a.pending === b.pending &&
    sameCondition(a.condition, b.condition)
  );
}

/** One bind. Rebuilds state whenever the client's state or the write status changes. */
class Binding implements VariableBinding {
  readonly state: Readable<BoundVariable>;
  private readonly value: Writable<BoundVariable>;
  private readonly stops: (() => void)[] = [];
  private watch: VariableWatch | null = null;
  private stopWatch: (() => void) | null = null;
  private open = true;

  constructor(
    private readonly binder: VariableBinder,
    readonly ref: VariableRef,
    private readonly options: BindOptions,
  ) {
    const { sources } = binder;
    if (options.visible ?? true) this.openWatch();
    this.value = new Writable(this.compute(), sameBound, sources.onError);
    const refresh = () => this.refresh();
    this.stops.push(
      sources.variables.state.subscribe(refresh),
      sources.ready.subscribe(refresh),
      sources.session.subscribe(refresh),
      binder.onChange(ref, refresh),
      binder.onCompoundChange(refresh),
    );
    this.state = {
      // Built from the current state on every read (never returns a stale status, even if another subscriber was called
      // first)
      get: () => {
        this.refresh();
        return this.value.get();
      },
      subscribe: (listener) => {
        let active = true;
        const off = this.value.subscribe((v) => {
          if (!active || !this.open) return;
          listener(v);
        });
        return () => {
          if (!active) return;
          active = false;
          off();
        };
      },
    };
  }

  private refresh(): void {
    if (this.open) this.value.set(this.compute());
  }

  private compute(): BoundVariable {
    const { binder, ref } = this;
    const base = binder.snapshotFor(ref, this.watch?.value(ref));
    const block = this.blockOf(base.block, base.info, base.reading, base.pending);
    if (block === base.block) return base;
    return {
      ...base,
      block,
      launcherReason: block === 'launcher' ? binder.launcherReason() : null,
    };
  }

  private blockOf(
    base: WriteBlock | null,
    info: VariableInfo | undefined,
    reading: VariableReading | undefined,
    pending: WriteValue | null,
  ): WriteBlock | null {
    if (base !== null) return base;
    if (this.options.needsRange && info && !hasRange(info)) return 'no-range';
    if (this.options.needsValue && reading === undefined && pending === null) return 'no-value';
    return null;
  }

  private openWatch(): void {
    const { periodMs, history } = this.options;
    const watch = this.binder.sources.variables.watch([this.ref], { periodMs, history });
    this.watch = watch;
    this.stopWatch = watch.values.subscribe(() => this.refresh());
  }

  private closeWatch(): void {
    this.stopWatch?.();
    this.stopWatch = null;
    this.watch?.close();
    this.watch = null;
  }

  history(): HistoryPoint[] {
    return this.options.history && this.watch ? this.watch.history(this.ref) : [];
  }

  write(value: WriteValue): void {
    if (!this.open) return;
    if (this.compute().block !== null) return;
    this.binder.write(this.ref, value);
  }

  reject(message: string): void {
    if (this.open) this.binder.reject(this.ref, message);
  }

  clearInvalid(): void {
    if (this.open) this.binder.clearInvalid(this.ref);
  }

  setVisible(visible: boolean): void {
    if (!this.open || visible === (this.watch !== null)) return;
    if (visible) this.openWatch();
    else this.closeWatch();
    this.refresh();
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    for (const stop of this.stops) stop();
    this.closeWatch();
  }
}
