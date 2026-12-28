import { ActionError, type AbortSignalLike } from './front-types';
import { sameRunTarget, type RunTarget } from './session';
import { Reason, isHolding, launcherAnswer } from './session-state';
import { callEach } from './values';
import {
  IDLE_WRITE_STATUS,
  WriteBlock,
  WriteOutcomePhase,
  WriteStatus,
  WriteValue,
  pauseStopPointOf,
  sameEditableSchema,
  valueCondition,
  writeBlock,
} from './variable-state';
import {
  capturePeerTarget,
  copyWriteTargetRef,
  failedWriteError,
  isValidWriteTargetRef,
} from './variables-wire';
import { settleItemPhase } from './write-outcome';
import {
  InternalQueuedOperation,
  ON_SETTLED,
  OperationView,
  VariableInfo,
  VariableReading,
  VariableRef,
  VariablesState,
  WriteError,
  WriteOptions,
  WriteTargetRef,
} from './variables';
import {
  BinderEnqueueOptions,
  BinderWriteLatestOptions,
  BindOptions,
  BindingSources,
  BoundVariable,
  COMPOUND_BLOCK_MESSAGE,
  DROPPED_MESSAGE,
  EMPTY_WRITE_TRANSITIONS,
  Entry,
  EntrySnapshot,
  MAX_ENTRY_TRANSITIONS,
  PendingLatestSlot,
  SettledViewSnapshot,
  UnsettledOwner,
  VariableBinding,
  WriteOwner,
  WriteTransitionRecord,
  attachWriteStatusMeta,
  detachPendingLatestAbort,
  keyOf,
  readWriteStatusMeta,
} from './variable-binding-types';
import { ExplicitAdmissionCoordinator } from './variable-binding-explicit';
import { Binding } from './variable-binding-widget';

export { DROPPED_MESSAGE } from './variable-binding-types';
export type {
  BindOptions,
  BinderEnqueueOptions,
  BinderWriteLatestOptions,
  BindingSources,
  BoundVariable,
  VariableBinding,
} from './variable-binding-types';

// Single-authority GuiClient-scoped VariableBinder that serializes all normal writes
// (writeLatest / bind.write, variable.enqueue, variable.write, enqueueVariables, writeVariables,
// momentary) per key with monotonic entrySeq, lexicographical multi-key atomic reservation,
// pre-transport final gating, and the compound step-and-read exclusion seam. No framework needed.

interface CompoundOwner {
  readonly token: symbol;
  readonly target: RunTarget | null;
}

/**
 * Single-authority write admission, per-key FIFO serialization, multi-key lexicographical reservation,
 * compound step-and-read exclusion seam, and per-run variable write state coordinator. One per GuiClient.
 */
export class VariableBinder {
  private entries = new Map<string, Entry>();
  private entriesKey: string | null = null;
  private nextSeq = 0;
  private nextTransitionSeq = 0;
  private compoundOwner: CompoundOwner | null = null;
  private disposing = false;
  /** Per variable, the functions to call when the write status or compound block changes. */
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly compoundListeners = new Set<() => void>();
  /** Lookup table of the list (rebuilt when peers change). */
  private tableOf: VariablesState['peers'] | null = null;
  private table = new Map<string, Map<string, VariableInfo>>();
  private connectedPeers = new Set<string>();
  private readonly stops: (() => void)[] = [];
  private readonly explicit: ExplicitAdmissionCoordinator;

  constructor(readonly sources: BindingSources) {
    this.explicit = new ExplicitAdmissionCoordinator({
      sources,
      isDisposing: () => this.disposing,
      isCompoundStepActive: () => this.isCompoundStepActive(),
      entriesMap: () => this.entries,
      syncEntries: () => this.syncEntries(),
      nextEntrySeq: () => ++this.nextSeq,
      ensureEntry: (ref) => this.entry(ref),
      pruneIfIdle: (entry) => this.pruneIfIdle(entry),
      changed: (entry) => this.changed(entry),
      scheduleKey: (entry) => this.scheduleKey(entry),
      recordTransition: (entry, record) => this.recordTransition(entry, record),
      restorePendingOwner: (entry) => this.restorePendingOwner(entry),
      restoreRolledBackView: (snap, settledBehind) =>
        this.restoreRolledBackView(snap, settledBehind),
      applySettledView: (
        entry,
        ownerId,
        status,
        phase,
        clearProblem,
        problem,
        restoredOwnerId,
        viewIncarnation,
        supersededDispatchIncarnation,
      ) =>
        this.applySettledView(
          entry,
          ownerId,
          status,
          phase,
          clearProblem,
          problem,
          restoredOwnerId,
          viewIncarnation,
          supersededDispatchIncarnation,
        ),
      currentPeerIncarnation: (peer) => this.currentPeerIncarnation(peer),
      isSupersededPeerGeneration: (peer, pinnedIncarnation) =>
        this.isSupersededPeerGeneration(peer, pinnedIncarnation),
      evaluateFinalGate: (
        checkGate,
        signal,
        pinnedTarget,
        expectedSession,
        expectedRunEpoch,
        expectedLinkEpoch,
        deadline,
      ) =>
        this.evaluateFinalGate(
          checkGate,
          signal,
          pinnedTarget,
          expectedSession,
          expectedRunEpoch,
          expectedLinkEpoch,
          deadline,
        ),
    });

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
      this.explicit.cancelAllWaitingAdmissions(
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

  private isCompoundOwnerCurrent(): boolean {
    if (this.compoundOwner === null) return false;
    const ownerTarget = this.compoundOwner.target;
    if (ownerTarget !== null && this.sources.currentTarget) {
      return sameRunTarget(ownerTarget, this.sources.currentTarget());
    }
    return true;
  }

  /**
   * Whether a compound `stepAndRead` operation currently holds the client write exclusion gate
   * for the active run (or for `target` when supplied).
   */
  isCompoundStepActive(target?: RunTarget | null): boolean {
    if (!this.isCompoundOwnerCurrent()) return false;
    if (target !== undefined && this.compoundOwner!.target !== null) {
      return sameRunTarget(this.compoundOwner!.target, target);
    }
    return true;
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
   * compound step or any normal write admission/sending/unsent-latest is active for the current run.
   */
  beginCompoundStep(target?: RunTarget | null): symbol | null {
    this.syncEntries();
    if (this.compoundOwner !== null && !this.isCompoundOwnerCurrent()) {
      this.compoundOwner = null;
      this.notifyCompoundChange();
    }
    if (this.compoundOwner !== null || this.hasActiveNormalWriteAdmission()) {
      return null;
    }
    const resolvedTarget: RunTarget | null =
      target !== undefined
        ? target
          ? { instance: target.instance, run_id: target.run_id }
          : null
        : (() => {
            const cur = this.sources.currentTarget?.() ?? null;
            return cur ? { instance: cur.instance, run_id: cur.run_id } : null;
          })();
    const token = Symbol('compound-step');
    this.compoundOwner = { token, target: resolvedTarget };
    this.reconcileInvalid();
    this.notifyCompoundChange();
    return token;
  }

  /**
   * Releases the compound exclusion gate iff `token` matches the current owner.
   * Never auto-pumps any writes on release.
   */
  endCompoundStep(token: symbol): boolean {
    if (this.compoundOwner?.token !== token) return false;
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

  /** Whether that participant is connected (`null` if the peer is not in the current run). */
  peerConnectedStatus(peer: string): boolean | null {
    this.lookUp();
    if (!this.table.has(peer)) return null;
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
      compoundStepActive: this.isCompoundStepActive(),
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
    const entry = this.existingEntry(ref);
    if (!entry || this.isSupersededPeerGeneration(ref.peer, entry.statusIncarnation)) {
      return IDLE_WRITE_STATUS;
    }
    return entry.status;
  }

  /** Lossless per-variable write phase in the current run (`idle` when none). */
  phase(ref: VariableRef): WriteOutcomePhase {
    const entry = this.existingEntry(ref);
    if (!entry || this.isSupersededPeerGeneration(ref.peer, entry.statusIncarnation)) {
      return 'idle';
    }
    return entry.phase;
  }

  /** Monotonic coordinator transition sequence for that variable (`0` when no write transitions occurred in the current run). */
  transitionSeq(ref: VariableRef): number {
    return this.existingEntry(ref)?.transitionSeq ?? 0;
  }

  /** Recent coordinator-authored write transitions for that variable in the current run. */
  transitions(ref: VariableRef): readonly WriteTransitionRecord[] {
    return this.existingEntry(ref)?.transitions ?? EMPTY_WRITE_TRANSITIONS;
  }

  /** Active run identifier observed by this binder (`null` when no run). */
  currentRunId(): string | null {
    return this.syncEntries();
  }

  private recordTransition(
    entry: Entry,
    record: Omit<WriteTransitionRecord, 'transitionSeq'>,
  ): number {
    const seq = ++this.nextTransitionSeq;
    const full: WriteTransitionRecord = { transitionSeq: seq, ...record };
    entry.transitionSeq = seq;
    entry.transitions.push(full);
    if (entry.transitions.length > MAX_ENTRY_TRANSITIONS) {
      entry.transitions.splice(0, entry.transitions.length - MAX_ENTRY_TRANSITIONS);
    }
    return seq;
  }

  /** The value sent whose result has not arrived yet (null if none). */
  pending(ref: VariableRef): WriteValue | null {
    const entry = this.existingEntry(ref);
    if (!entry || this.isSupersededPeerGeneration(ref.peer, entry.pendingIncarnation)) {
      return null;
    }
    return entry.pending;
  }

  /** Raw unsent value currently buffered in the single-slot `writeLatest` slot (null if none). */
  pendingLatestValue(ref: VariableRef): WriteValue | null {
    const slot = this.existingEntry(ref)?.pendingLatest;
    if (!slot) return null;
    return this.isSupersededPeerGeneration(ref.peer, slot.peerTarget.incarnation)
      ? null
      : slot.value;
  }

  /** Last write problem recorded for that variable in the current run (null if none). */
  problem(ref: VariableRef): Reason | null {
    const entry = this.existingEntry(ref);
    if (!entry || this.isSupersededPeerGeneration(ref.peer, entry.problemIncarnation)) {
      return null;
    }
    return entry.problem;
  }

  /** Whether any non-silent write for this variable is queued for admission, sending, or awaiting ECU apply. */
  hasActiveWrite(ref: VariableRef): boolean {
    const entry = this.existingEntry(ref);
    if (!entry) return false;
    if (
      (entry.sendingOwner !== null &&
        !entry.sendingOwner.silentView &&
        !this.isSupersededOwnerForPeer(ref.peer, entry.sendingOwner)) ||
      entry.waitQueue.some(
        (admission) =>
          !admission.silentView &&
          !this.isSupersededPeerGeneration(
            ref.peer,
            admission.targets[ref.peer]?.incarnation ?? '',
          ),
      ) ||
      (entry.pendingLatest !== null &&
        !this.isSupersededPeerGeneration(ref.peer, entry.pendingLatest.peerTarget.incarnation))
    ) {
      return true;
    }
    for (const unsettled of entry.unsettledOwners.values()) {
      if (!this.isSupersededPeerGeneration(ref.peer, unsettled.peerIncarnation)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Pure, zero-subscription, side-effect-free snapshot of `BoundVariable` for `FrontVariable.get()`
   * and `front.variables()`. Does not open a `VariableWatch` or allocate a `Binding`.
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
  recordWaitProblem(
    ref: VariableRef,
    session: string,
    runEpoch: number,
    reason: Reason,
    ownerId?: number | null,
  ): void {
    if (this.syncEntries() !== session || this.sources.variables.runEpoch() !== runEpoch) return;
    const entry = this.existingEntry(ref);
    if (!entry || entry.unsettledOwners.size === 0) return;
    if (ownerId !== undefined && ownerId !== null) {
      const unsettled = entry.unsettledOwners.get(ownerId);
      if (!unsettled || this.isSupersededPeerGeneration(ref.peer, unsettled.peerIncarnation)) {
        return;
      }
      entry.problem = reason;
      entry.problemIncarnation = unsettled.peerIncarnation || null;
      this.changed(entry);
      return;
    }
    let newest: UnsettledOwner | null = null;
    let newestId = -1;
    for (const [id, unsettled] of entry.unsettledOwners) {
      if (!this.isSupersededPeerGeneration(ref.peer, unsettled.peerIncarnation) && id > newestId) {
        newestId = id;
        newest = unsettled;
      }
    }
    if (!newest) return;
    entry.problem = reason;
    entry.problemIncarnation = newest.peerIncarnation || null;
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
   * Writes latest value (`void`). Does nothing when write-blocked (including during compound step),
   * when `signal` is already aborted, or when `target` does not match the active run.
   * If a write is currently sending or explicit writes are waiting on this key, holds only the latest
   * unsent value with monotonic `entrySeq` so explicit writes stay strictly ordered.
   */
  writeLatest(ref: VariableRef, value: WriteValue, options?: BinderWriteLatestOptions): void {
    if (this.disposing || this.isCompoundStepActive()) return;
    if (options?.signal?.aborted) return;
    if (this.block(ref) !== null) return;
    const pinnedTarget =
      options?.target !== undefined
        ? options.target
          ? { instance: options.target.instance, run_id: options.target.run_id }
          : null
        : (this.sources.currentTarget?.() ?? null);
    if (
      pinnedTarget !== null &&
      this.sources.currentTarget &&
      !sameRunTarget(pinnedTarget, this.sources.currentTarget())
    ) {
      return;
    }
    const entry = this.entry(ref);
    if (!entry) return;
    if (pinnedTarget !== null && pinnedTarget.run_id !== entry.session) return;
    const peerTarget =
      options?.peerTarget !== undefined
        ? isValidWriteTargetRef(options.peerTarget)
          ? copyWriteTargetRef(options.peerTarget)
          : null
        : capturePeerTarget(this.sources.variables.state.get().peers, ref.peer);
    if (peerTarget === null) return;
    const entrySeq = ++this.nextSeq;
    if (entry.sendingOwner !== null || entry.waitQueue.length > 0) {
      const prevPendingLatest = entry.pendingLatest;
      detachPendingLatestAbort(prevPendingLatest);
      const slot: PendingLatestSlot = {
        entrySeq,
        value,
        target: pinnedTarget,
        peerTarget,
        atMs: options?.atMs,
        late: options?.late,
        signal: options?.signal,
        initiator: options?.initiator ?? null,
        callId: options?.callId ?? null,
        onAbort: null,
      };
      if (slot.signal) {
        const onAbort = () => {
          if (entry.pendingLatest !== slot) return;
          detachPendingLatestAbort(slot);
          entry.pendingLatest = null;
          if (entry.lastOwnerId === slot.entrySeq) {
            this.restorePendingOwner(entry);
          }
          if (this.entries.get(entry.key) === entry) {
            this.pruneIfIdle(entry);
            this.changed(entry);
          }
        };
        slot.onAbort = onAbort;
        slot.signal.addEventListener('abort', onAbort, { once: true });
      }
      const slotSuperseded = this.isSupersededPeerGeneration(
        entry.ref.peer,
        peerTarget.incarnation,
      );
      entry.pendingLatest = slot;
      if (!slotSuperseded) {
        entry.pending = value;
        entry.pendingIncarnation = peerTarget.incarnation || null;
        entry.lastOwnerId = entrySeq;
        entry.invalidInfo = undefined;
        entry.problem = null;
        entry.problemIncarnation = null;
        if (
          entry.sendingOwner?.kind === 'latest' &&
          !this.isSupersededOwnerForPeer(entry.ref.peer, entry.sendingOwner)
        ) {
          entry.shownOwnerId = entry.sendingOwner.ownerId;
          entry.status = { kind: 'sending', value: entry.sendingOwner.value ?? value };
          entry.statusIncarnation = entry.sendingOwner.peerIncarnation || null;
          entry.phase = 'sending';
        }
      } else if (prevPendingLatest !== null && entry.lastOwnerId === prevPendingLatest.entrySeq) {
        this.restorePendingOwner(entry);
      }
      this.changed(entry);
      return;
    }
    detachPendingLatestAbort(entry.pendingLatest);
    entry.pendingLatest = null;
    this.sendLatest(
      entry,
      value,
      entrySeq,
      peerTarget,
      pinnedTarget,
      options?.atMs,
      options?.late,
      options?.signal,
      options?.initiator ?? null,
      options?.callId ?? null,
    );
  }

  /** Low-level widget binding write (delegates to `writeLatest`). */
  write(ref: VariableRef, value: WriteValue): void {
    this.writeLatest(ref, value);
  }

  // --- Normal Write Entry 2: Explicit Single / Multi-Key Promise Write ------------------------

  enqueueExplicit(
    grouped: Record<string, Record<string, WriteValue>>,
    options: BinderEnqueueOptions,
  ): Promise<InternalQueuedOperation> {
    return this.explicit.enqueueExplicit(grouped, options);
  }

  /**
   * Shows an error the widget found before sending (not a number, out of range and so on) as the write status. Leaves
   * alone the write being sent, the write waiting for its result and the next value held. Ignored when write-blocked.
   */
  reject(
    ref: VariableRef,
    message: string,
    initiator: symbol | null = null,
    value: WriteValue = '',
  ): void {
    if (this.block(ref) !== null) return;
    const entry = this.entry(ref);
    if (!entry) return;
    const tSeq =
      initiator !== null
        ? this.recordTransition(entry, {
            kind: 'not-applied',
            initiator,
            callId: null,
            run_id: entry.session,
            seq: null,
            peer: entry.ref.peer,
            name: entry.ref.name,
            value,
            at_ms: null,
            late: false,
            code: 'invalid-argument',
            message,
            operation: null,
            error: new ActionError('invalid-argument', message, 'refused'),
          })
        : entry.transitionSeq;
    entry.shownOwnerId = null;
    entry.status = attachWriteStatusMeta(
      { kind: 'invalid', message },
      {
        transitionSeq: tSeq,
        run_id: entry.session,
        late: false,
        operation: null,
        initiator,
      },
    );
    entry.statusIncarnation = this.currentPeerIncarnation(ref.peer);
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
    if (
      !entry ||
      entry.status.kind !== 'invalid' ||
      this.isSupersededPeerGeneration(ref.peer, entry.statusIncarnation)
    ) {
      return;
    }
    entry.status = IDLE_WRITE_STATUS;
    entry.statusIncarnation = null;
    entry.phase = 'idle';
    entry.invalidInfo = undefined;
    this.pruneIfIdle(entry);
    this.changed(entry);
  }

  // --- Scheduling & Pre-Transport Final Gate --------------------------------------------------

  private scheduleKey(entry: Entry): void {
    if (this.entries.get(entry.key) !== entry) return;
    if (entry.sendingOwner !== null) return;

    const nextExplicit = entry.waitQueue[0] ?? null;
    const nextLatest = entry.pendingLatest;

    if (nextExplicit && (!nextLatest || nextExplicit.ownerId < nextLatest.entrySeq)) {
      this.explicit.tryStartAdmission(nextExplicit);
      return;
    }

    if (nextLatest) {
      detachPendingLatestAbort(nextLatest);
      entry.pendingLatest = null;
      const sameRun =
        this.sources.variables.state.get().run_id === entry.session &&
        this.sources.variables.runEpoch() === entry.epoch;
      const targetOk =
        nextLatest.target === null ||
        !this.sources.currentTarget ||
        sameRunTarget(nextLatest.target, this.sources.currentTarget());
      if (
        sameRun &&
        targetOk &&
        !nextLatest.signal?.aborted &&
        !this.isCompoundStepActive() &&
        this.block(entry.ref) === null
      ) {
        this.sendLatest(
          entry,
          nextLatest.value,
          nextLatest.entrySeq,
          nextLatest.peerTarget,
          nextLatest.target,
          nextLatest.atMs,
          nextLatest.late,
          nextLatest.signal,
          nextLatest.initiator,
          nextLatest.callId,
        );
        return;
      }
      let tSeq = entry.transitionSeq;
      if (sameRun && targetOk && !nextLatest.signal?.aborted && !this.disposing) {
        const blk = this.block(entry.ref);
        const code =
          blk === 'launcher' ? (this.launcherReason()?.code ?? 'dropped') : (blk ?? 'dropped');
        const msg =
          blk === 'launcher'
            ? (this.launcherReason()?.message ?? DROPPED_MESSAGE)
            : DROPPED_MESSAGE;
        tSeq = this.recordTransition(entry, {
          kind: 'not-applied',
          initiator: nextLatest.initiator,
          callId: nextLatest.callId,
          run_id: entry.session,
          seq: null,
          peer: entry.ref.peer,
          name: entry.ref.name,
          value: nextLatest.value,
          at_ms: null,
          late: false,
          code,
          message: msg,
          operation: null,
          error: new ActionError(code, msg, 'refused'),
        });
      }
      const droppedIncarnation = nextLatest.peerTarget.incarnation || null;
      const droppedSuperseded = this.isSupersededPeerGeneration(entry.ref.peer, droppedIncarnation);
      if (!droppedSuperseded) {
        entry.pending = null;
        entry.pendingIncarnation = null;
        entry.shownOwnerId = nextLatest.entrySeq;
        entry.status = attachWriteStatusMeta(
          { kind: 'dropped', message: DROPPED_MESSAGE, value: nextLatest.value },
          {
            transitionSeq: tSeq,
            run_id: entry.session,
            late: false,
            operation: null,
            initiator: nextLatest.initiator,
          },
        );
        entry.statusIncarnation = droppedIncarnation;
        entry.phase = 'not-applied';
        entry.invalidInfo = undefined;
        entry.problem = null;
        entry.problemIncarnation = null;
      } else if (entry.lastOwnerId === nextLatest.entrySeq) {
        entry.pending = null;
        entry.pendingIncarnation = null;
      }
      this.changed(entry);
      // If an explicit waiter is still queued behind the dropped latest, try starting it.
      if (entry.waitQueue[0]) {
        this.explicit.tryStartAdmission(entry.waitQueue[0]);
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
    signal: AbortSignalLike | undefined,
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
      this.sources.variables.state.get().run_id !== expectedSession ||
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
    if (this.isCompoundStepActive(pinnedTarget ?? undefined)) {
      return new ActionError('step-in-progress', COMPOUND_BLOCK_MESSAGE, 'refused');
    }
    return null;
  }

  /**
   * Recomputes `(entry.pending, entry.lastOwnerId)` from the newest still-active non-silent owner
   * (`pendingLatest`, non-silent `sendingOwner`, or `unsettledOwners`), or clears both when none exist.
   */
  private restorePendingOwner(entry: Entry): void {
    if (
      entry.pendingLatest !== null &&
      !this.isSupersededPeerGeneration(entry.ref.peer, entry.pendingLatest.peerTarget.incarnation)
    ) {
      entry.pending = entry.pendingLatest.value;
      entry.pendingIncarnation = entry.pendingLatest.peerTarget.incarnation || null;
      entry.lastOwnerId = entry.pendingLatest.entrySeq;
      return;
    }
    let bestId = 0;
    let bestValue: WriteValue | null = null;
    let bestIncarnation: string | null = null;
    if (
      entry.sendingOwner !== null &&
      !entry.sendingOwner.silentView &&
      !this.isSupersededOwnerForPeer(entry.ref.peer, entry.sendingOwner)
    ) {
      const val =
        entry.sendingOwner.kind === 'latest'
          ? (entry.sendingOwner.value ?? null)
          : (entry.sendingOwner.valuesByKey?.get(entry.key) ?? null);
      if (val !== null) {
        bestId = entry.sendingOwner.ownerId;
        bestValue = val;
        bestIncarnation = this.ownerIncarnationForPeer(entry.ref.peer, entry.sendingOwner) || null;
      }
    }
    for (const [id, unsettled] of entry.unsettledOwners) {
      if (
        !this.isSupersededPeerGeneration(entry.ref.peer, unsettled.peerIncarnation) &&
        id > bestId
      ) {
        bestId = id;
        bestValue = unsettled.value;
        bestIncarnation = unsettled.peerIncarnation || null;
      }
    }
    entry.lastOwnerId = bestId;
    entry.pending = bestValue;
    entry.pendingIncarnation = bestIncarnation;
  }

  private canShowSupersededDiagnostic(
    entry: Entry,
    ownerId: number,
    dispatchIncarnation: string | null,
  ): boolean {
    if (
      dispatchIncarnation === null ||
      this.isSupersededPeerGeneration(entry.ref.peer, dispatchIncarnation)
    ) {
      return false;
    }
    if (
      this.hasActiveWrite(entry.ref) ||
      (entry.pending !== null &&
        !this.isSupersededPeerGeneration(entry.ref.peer, entry.pendingIncarnation))
    ) {
      return false;
    }
    const hasCurrentStatus =
      entry.status.kind !== 'idle' &&
      !this.isSupersededPeerGeneration(entry.ref.peer, entry.statusIncarnation);
    const statusMeta = hasCurrentStatus ? readWriteStatusMeta(entry.status) : null;
    const isSupersededDiagStatus =
      hasCurrentStatus && statusMeta?.supersededDiagnosticProblem !== undefined;
    if (hasCurrentStatus) {
      if (!isSupersededDiagStatus) {
        return false;
      }
      if (entry.shownOwnerId !== null && ownerId < entry.shownOwnerId) {
        return false;
      }
    }
    const hasCurrentProblem =
      entry.problem !== null &&
      !this.isSupersededPeerGeneration(entry.ref.peer, entry.problemIncarnation);
    if (
      hasCurrentProblem &&
      (!isSupersededDiagStatus || entry.problem !== statusMeta?.supersededDiagnosticProblem)
    ) {
      return false;
    }
    return true;
  }

  private applySettledView(
    entry: Entry,
    ownerId: number,
    status: WriteStatus,
    phase: WriteOutcomePhase,
    clearProblem: boolean,
    problem: Reason | null,
    restoredOwnerId: number = ownerId,
    viewIncarnation: string | null = null,
    supersededDispatchIncarnation: string | null = null,
  ): void {
    if (supersededDispatchIncarnation !== null) {
      if (!this.canShowSupersededDiagnostic(entry, ownerId, supersededDispatchIncarnation)) {
        return;
      }
      const existingMeta = readWriteStatusMeta(status);
      attachWriteStatusMeta(
        status,
        existingMeta
          ? { ...existingMeta, supersededDiagnosticProblem: problem }
          : {
              transitionSeq: entry.transitionSeq,
              run_id: entry.session,
              late: false,
              operation: null,
              initiator: null,
              supersededDiagnosticProblem: problem,
            },
      );
      if (problem) {
        entry.problem = problem;
        entry.problemIncarnation = supersededDispatchIncarnation;
      }
      entry.status = status;
      entry.statusIncarnation = supersededDispatchIncarnation;
      entry.phase = phase;
      entry.invalidInfo = undefined;
      entry.shownOwnerId = restoredOwnerId;
      return;
    }
    const superseded = this.isSupersededPeerGeneration(entry.ref.peer, viewIncarnation);
    if (clearProblem) {
      if (entry.shownOwnerId === ownerId && !superseded) {
        entry.problem = null;
        entry.problemIncarnation = null;
      }
    } else if (problem && !superseded && this.canWriteFailureProblem(entry, ownerId)) {
      entry.problem = problem;
      entry.problemIncarnation = viewIncarnation;
    }
    if (entry.shownOwnerId === ownerId) {
      entry.status = status;
      entry.statusIncarnation = viewIncarnation;
      entry.phase = phase;
      entry.shownOwnerId = restoredOwnerId;
    } else if (
      !superseded &&
      entry.sendingOwner !== null &&
      !entry.sendingOwner.silentView &&
      entry.shownOwnerId === entry.sendingOwner.ownerId &&
      ownerId < entry.shownOwnerId
    ) {
      if (entry.settledBehind === null || ownerId >= entry.settledBehind.ownerId) {
        entry.settledBehind = {
          ownerId,
          status,
          phase,
          clearProblem,
          problem,
          incarnation: viewIncarnation,
        };
      }
    }
  }

  private restoreRolledBackView(
    snap: EntrySnapshot,
    settledBehind: SettledViewSnapshot | null,
  ): void {
    const { entry } = snap;
    const snapInProgress =
      snap.status.kind === 'sending' ||
      snap.status.kind === 'queued' ||
      snap.phase === 'sending' ||
      snap.phase === 'queued';
    const snapStillActive =
      snap.shownOwnerId !== null &&
      (entry.unsettledOwners.has(snap.shownOwnerId) ||
        (entry.sendingOwner !== null &&
          !entry.sendingOwner.silentView &&
          entry.sendingOwner.ownerId === snap.shownOwnerId));
    if (snapInProgress && !snapStillActive) {
      if (
        settledBehind !== null &&
        (snap.shownOwnerId === null || settledBehind.ownerId >= snap.shownOwnerId)
      ) {
        entry.status = settledBehind.status;
        entry.statusIncarnation = settledBehind.incarnation;
        entry.phase = settledBehind.phase;
        entry.invalidInfo = undefined;
        if (settledBehind.clearProblem) {
          entry.problem = null;
          entry.problemIncarnation = null;
        } else if (settledBehind.problem !== null) {
          entry.problem = settledBehind.problem;
          entry.problemIncarnation = settledBehind.incarnation;
        }
        entry.shownOwnerId = settledBehind.ownerId;
        return;
      }
      if (entry.problem !== null) {
        entry.status = {
          kind: entry.problem.code === 'closed' ? 'closed' : 'no-answer',
          message: entry.problem.message,
          code: entry.problem.code === 'closed' ? null : entry.problem.code,
          seq: snap.status.kind === 'queued' ? snap.status.seq : null,
          value: 'value' in snap.status ? snap.status.value : null,
        };
        entry.statusIncarnation = entry.problemIncarnation;
        entry.phase = 'unknown';
        entry.invalidInfo = undefined;
        entry.shownOwnerId = snap.shownOwnerId;
        return;
      }
      entry.status = IDLE_WRITE_STATUS;
      entry.statusIncarnation = null;
      entry.phase = 'idle';
      entry.invalidInfo = undefined;
      entry.shownOwnerId = null;
      return;
    }
    entry.status = snap.status;
    entry.statusIncarnation = snap.statusIncarnation;
    entry.phase = snap.phase;
    entry.invalidInfo = snap.invalidInfo;
    if (entry.problem === null) {
      entry.problem = snap.problem;
      entry.problemIncarnation = snap.problemIncarnation;
    }
    entry.shownOwnerId = snap.shownOwnerId;
  }

  private consumeSettledBehind(entry: Entry): SettledViewSnapshot | null {
    const snap = entry.settledBehind;
    entry.settledBehind = null;
    return snap;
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
    this.explicit.cancelAllWaitingAdmissions(
      new ActionError('offline', 'the connection to the GUI server is down', 'refused'),
      true,
    );
  }

  private onConnectionEpochChange(): void {
    if (!this.disposing && !this.connected()) {
      this.cancelOfflineWaiting();
    }
  }

  private currentPeerIncarnation(peer: string): string | null {
    const current =
      this.sources.variables.peerIncarnation?.(peer) ??
      this.sources.variables.state.get().peers.find((p) => p.name === peer)?.incarnation;
    return typeof current === 'string' && current.length > 0 ? current : null;
  }

  /**
   * Whether `pinnedIncarnation` has been superseded by a distinct non-empty launch `incarnation`
   * observed for `peer` in the current run (`VariablesFeed.peerIncarnation`). Same-generation
   * reconnects and temporary disconnects/omissions keep the same incarnation and return `false`.
   */
  private isSupersededPeerGeneration(
    peer: string,
    pinnedIncarnation: string | null | undefined,
  ): boolean {
    if (!pinnedIncarnation) return false;
    const currentIncarnation = this.currentPeerIncarnation(peer);
    return currentIncarnation !== null && currentIncarnation !== pinnedIncarnation;
  }

  private ownerIncarnationForPeer(peer: string, owner: WriteOwner): string {
    return owner.kind === 'latest'
      ? (owner.peerIncarnation ?? '')
      : (owner.targets?.[peer]?.incarnation ?? '');
  }

  private isSupersededOwnerForPeer(peer: string, owner: WriteOwner): boolean {
    return this.isSupersededPeerGeneration(peer, this.ownerIncarnationForPeer(peer, owner));
  }

  private syncEntries(): string | null {
    const runId = this.sources.variables.state.get().run_id;
    const epoch = this.sources.variables.runEpoch();
    const entryKey = runId === null ? null : `${epoch}:${runId}`;
    let compoundCleared = false;
    if (entryKey !== this.entriesKey) {
      if (this.compoundOwner !== null) {
        const curTarget = this.sources.currentTarget?.() ?? null;
        if (
          this.compoundOwner.target === null ||
          curTarget === null ||
          !sameRunTarget(this.compoundOwner.target, curTarget)
        ) {
          this.compoundOwner = null;
          compoundCleared = true;
        }
      }
      this.explicit.cancelAllWaitingAdmissions(
        new ActionError(
          'session-changed',
          'the target run changed before the write was sent',
          'refused',
        ),
      );
      for (const entry of this.entries.values()) {
        detachPendingLatestAbort(entry.pendingLatest);
      }
      this.entries = new Map();
      this.entriesKey = entryKey;
    } else if (this.compoundOwner !== null && !this.isCompoundOwnerCurrent()) {
      this.compoundOwner = null;
      compoundCleared = true;
    }
    if (compoundCleared) {
      this.notifyCompoundChange();
    }
    return runId;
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
        !sameEditableSchema(entry.invalidInfo, this.find(entry.ref)) ||
        this.isSupersededPeerGeneration(entry.ref.peer, entry.statusIncarnation)
      ) {
        entry.status = IDLE_WRITE_STATUS;
        entry.statusIncarnation = null;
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
      entry.status === IDLE_WRITE_STATUS &&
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
        status: IDLE_WRITE_STATUS,
        statusIncarnation: null,
        phase: 'idle',
        invalidInfo: undefined,
        pending: null,
        pendingIncarnation: null,
        sendingOwner: null,
        pendingLatest: null,
        waitQueue: [],
        unsettledOwners: new Map(),
        lastOwnerId: 0,
        shownOwnerId: null,
        problem: null,
        problemIncarnation: null,
        settledBehind: null,
        transitionSeq: 0,
        transitions: [],
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private sendLatest(
    entry: Entry,
    value: WriteValue,
    ownerId: number,
    peerTarget: WriteTargetRef,
    explicitTarget?: RunTarget | null,
    atMs?: number,
    late?: 'reject' | 'apply',
    signal?: AbortSignalLike,
    initiator: symbol | null = null,
    callId: symbol | null = null,
  ): void {
    const linkEpoch = this.sources.connectionEpoch();
    const pinnedTarget =
      explicitTarget !== undefined ? explicitTarget : (this.sources.currentTarget?.() ?? null);
    const targetCopy = pinnedTarget
      ? { instance: pinnedTarget.instance, run_id: pinnedTarget.run_id }
      : null;
    const owner: WriteOwner = {
      ownerId,
      kind: 'latest',
      keys: [entry.key],
      session: entry.session,
      runEpoch: entry.epoch,
      value,
      peerIncarnation: peerTarget.incarnation,
      initiator,
      callId,
    };
    const { peer, name } = entry.ref;
    const pinnedIncarnation = peerTarget.incarnation || null;
    const dispatchIncarnation = this.currentPeerIncarnation(peer);
    const startedSuperseded = this.isSupersededPeerGeneration(peer, pinnedIncarnation);
    const claimsView = !startedSuperseded;
    const supersededDispatchIncFor = (itemPhase: WriteOutcomePhase): string | null =>
      startedSuperseded && itemPhase === 'not-applied' ? dispatchIncarnation : null;
    const singleWirePeerKeys = new Map<string, readonly string[]>([[peer, [name]]]);
    const prevStatus = entry.status;
    const prevPhase = entry.phase;
    const prevShownOwnerId = entry.shownOwnerId;
    const prevInProgress =
      prevStatus.kind === 'sending' ||
      prevStatus.kind === 'queued' ||
      prevPhase === 'sending' ||
      prevPhase === 'queued';
    entry.sendingOwner = owner;
    if (claimsView) {
      entry.settledBehind = null;
      entry.lastOwnerId = ownerId;
      entry.shownOwnerId = ownerId;
      entry.status = { kind: 'sending', value };
      entry.statusIncarnation = pinnedIncarnation;
      entry.phase = 'sending';
      entry.invalidInfo = undefined;
      entry.problem = null;
      entry.problemIncarnation = null;
      entry.pending = value;
      entry.pendingIncarnation = pinnedIncarnation;
    }

    const finishSettled = (
      status: WriteStatus,
      phase: WriteOutcomePhase,
      clearProblem: boolean,
      problem: Reason | null,
      restoredOwnerId: number = ownerId,
      preservePendingLatest = false,
      viewIncarnation: string | null = pinnedIncarnation,
      supersededDispatchIncarnation: string | null = null,
    ) => {
      entry.unsettledOwners.delete(ownerId);
      let clearedPendingSeq: number | null = null;
      const releasedSending = entry.sendingOwner === owner;
      if (releasedSending) {
        entry.sendingOwner = null;
        const preserveDueToNewerGen =
          entry.pendingLatest !== null &&
          this.isSupersededPeerGeneration(peer, pinnedIncarnation) &&
          !this.isSupersededPeerGeneration(peer, entry.pendingLatest.peerTarget.incarnation);
        if (
          !preservePendingLatest &&
          !preserveDueToNewerGen &&
          entry.pendingLatest !== null &&
          (entry.waitQueue.length === 0 ||
            entry.pendingLatest.entrySeq < entry.waitQueue[0].ownerId)
        ) {
          clearedPendingSeq = entry.pendingLatest.entrySeq;
          detachPendingLatestAbort(entry.pendingLatest);
          entry.pendingLatest = null;
        }
      }
      if (
        (entry.lastOwnerId === ownerId || entry.lastOwnerId === clearedPendingSeq) &&
        entry.pendingLatest === null
      ) {
        entry.pending = null;
        entry.pendingIncarnation = null;
      }
      if (this.entries.get(entry.key) === entry) {
        this.applySettledView(
          entry,
          ownerId,
          status,
          phase,
          clearProblem,
          problem,
          restoredOwnerId,
          viewIncarnation,
          supersededDispatchIncarnation,
        );
        this.changed(entry);
        if (releasedSending) {
          this.scheduleKey(entry);
        } else {
          this.pruneIfIdle(entry);
        }
      }
    };

    // A synchronous subscriber can close the client, drop the WS, start a compound step, or switch runs.
    this.changed(entry);
    const settledBehind = claimsView ? this.consumeSettledBehind(entry) : null;
    if (
      signal?.aborted ||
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
      this.sources.variables.state.get().run_id !== entry.session ||
      this.sources.variables.runEpoch() !== entry.epoch ||
      this.isCompoundStepActive(targetCopy ?? undefined) ||
      this.block(entry.ref) !== null
    ) {
      const prevStillActive =
        prevShownOwnerId !== null && entry.unsettledOwners.has(prevShownOwnerId);
      if (
        claimsView &&
        prevInProgress &&
        !prevStillActive &&
        settledBehind !== null &&
        (prevShownOwnerId === null || settledBehind.ownerId >= prevShownOwnerId) &&
        !settledBehind.clearProblem
      ) {
        finishSettled(
          settledBehind.status,
          settledBehind.phase,
          false,
          settledBehind.problem,
          settledBehind.ownerId,
          false,
          settledBehind.incarnation,
        );
        return;
      }
      const sameRunDrop =
        !signal?.aborted &&
        !this.disposing &&
        this.entries.get(entry.key) === entry &&
        this.sources.variables.state.get().run_id === entry.session &&
        this.sources.variables.runEpoch() === entry.epoch &&
        (targetCopy === null ||
          !this.sources.currentTarget ||
          sameRunTarget(targetCopy, this.sources.currentTarget()));
      let dropSeq = entry.transitionSeq;
      if (sameRunDrop) {
        const blk = this.block(entry.ref);
        const code =
          blk === 'launcher' ? (this.launcherReason()?.code ?? 'dropped') : (blk ?? 'dropped');
        const msg =
          blk === 'launcher'
            ? (this.launcherReason()?.message ?? DROPPED_MESSAGE)
            : DROPPED_MESSAGE;
        dropSeq = this.recordTransition(entry, {
          kind: 'not-applied',
          initiator,
          callId,
          run_id: entry.session,
          seq: null,
          peer,
          name,
          value,
          at_ms: null,
          late: false,
          code,
          message: msg,
          operation: null,
          error: new ActionError(code, msg, 'refused'),
        });
      }
      finishSettled(
        attachWriteStatusMeta(
          { kind: 'dropped', message: DROPPED_MESSAGE, value },
          {
            transitionSeq: dropSeq,
            run_id: entry.session,
            late: false,
            operation: null,
            initiator,
          },
        ),
        'not-applied',
        false,
        null,
      );
      return;
    }

    const onSettledOutcome = (outcome: OperationView | WriteError) => {
      const sameRun = this.entries.get(entry.key) === entry;
      if (outcome instanceof WriteError) {
        if (outcome.kind === 'failed' && outcome.operation !== null) {
          const itemPhase = settleItemPhase(outcome.operation, peer, name, singleWirePeerKeys);
          const peerResult = Object.hasOwn(outcome.operation.peers, peer)
            ? outcome.operation.peers[peer]
            : undefined;
          const runId = outcome.operation.run_id || entry.session;
          const isLate = peerResult?.late ?? false;
          if (itemPhase === 'applied') {
            const atMs = peerResult?.applied_at_ms ?? null;
            const tSeq = sameRun
              ? this.recordTransition(entry, {
                  kind: 'applied',
                  initiator,
                  callId,
                  run_id: runId,
                  seq: outcome.operation.seq,
                  peer,
                  name,
                  value,
                  at_ms: atMs,
                  late: isLate,
                  code: null,
                  message: null,
                  operation: outcome.operation,
                  error: null,
                })
              : entry.transitionSeq;
            finishSettled(
              attachWriteStatusMeta(
                {
                  kind: 'applied',
                  at_ms: atMs,
                  seq: outcome.operation.seq,
                  value,
                },
                {
                  transitionSeq: tSeq,
                  run_id: runId,
                  late: isLate,
                  operation: outcome.operation,
                  initiator,
                },
              ),
              'applied',
              true,
              null,
              ownerId,
              outcome.operation.done,
            );
            return;
          }
          const code = outcome.code ?? outcome.kind;
          const actionErr = new ActionError(
            code,
            outcome.message,
            itemPhase === 'unknown' ? 'unknown' : 'refused',
            [],
            undefined,
            outcome.operation,
          );
          const tSeq = sameRun
            ? this.recordTransition(entry, {
                kind: itemPhase,
                initiator,
                callId,
                run_id: runId,
                seq: outcome.operation.seq,
                peer,
                name,
                value,
                at_ms: null,
                late: isLate,
                code,
                message: outcome.message,
                operation: outcome.operation,
                error: actionErr,
              })
            : entry.transitionSeq;
          finishSettled(
            attachWriteStatusMeta(
              {
                kind: outcome.kind,
                message: outcome.message,
                code: outcome.code,
                seq: outcome.operation.seq,
                value,
                phase: itemPhase,
              },
              {
                transitionSeq: tSeq,
                run_id: runId,
                late: isLate,
                operation: outcome.operation,
                initiator,
              },
            ),
            itemPhase,
            false,
            { code, message: outcome.message },
            ownerId,
            outcome.operation.done && itemPhase !== 'unknown',
            pinnedIncarnation,
            supersededDispatchIncFor(itemPhase),
          );
          return;
        }
        const phase = outcome.kind === 'refused' ? 'not-applied' : 'unknown';
        const code = outcome.code ?? outcome.kind;
        const runId = outcome.operation?.run_id || entry.session;
        const actionErr = new ActionError(
          code,
          outcome.message,
          phase === 'unknown' ? 'unknown' : 'refused',
          [],
          undefined,
          outcome.operation,
        );
        const tSeq = sameRun
          ? this.recordTransition(entry, {
              kind: phase,
              initiator,
              callId,
              run_id: runId,
              seq: outcome.operation?.seq ?? null,
              peer,
              name,
              value,
              at_ms: null,
              late: false,
              code,
              message: outcome.message,
              operation: outcome.operation,
              error: actionErr,
            })
          : entry.transitionSeq;
        const failedStatus: WriteStatus =
          outcome.kind === 'failed'
            ? {
                kind: outcome.kind,
                message: outcome.message,
                code: outcome.code,
                seq: outcome.operation?.seq ?? null,
                value,
                phase,
              }
            : {
                kind: outcome.kind,
                message: outcome.message,
                code: outcome.code,
                seq: outcome.operation?.seq ?? null,
                value,
              };
        finishSettled(
          attachWriteStatusMeta(failedStatus, {
            transitionSeq: tSeq,
            run_id: runId,
            late: false,
            operation: outcome.operation,
            initiator,
          }),
          phase,
          false,
          { code, message: outcome.message },
          ownerId,
          false,
          pinnedIncarnation,
          supersededDispatchIncFor(phase),
        );
      } else {
        const peerResult = Object.hasOwn(outcome.peers, peer) ? outcome.peers[peer] : undefined;
        const itemPhase = settleItemPhase(outcome, peer, name, singleWirePeerKeys);
        const runId = outcome.run_id || entry.session;
        const isLate = peerResult?.late ?? false;
        if (itemPhase === 'applied') {
          const atMs = peerResult?.applied_at_ms ?? null;
          const tSeq = sameRun
            ? this.recordTransition(entry, {
                kind: 'applied',
                initiator,
                callId,
                run_id: runId,
                seq: outcome.seq,
                peer,
                name,
                value,
                at_ms: atMs,
                late: isLate,
                code: null,
                message: null,
                operation: outcome,
                error: null,
              })
            : entry.transitionSeq;
          finishSettled(
            attachWriteStatusMeta(
              {
                kind: 'applied',
                at_ms: atMs,
                seq: outcome.seq,
                value,
              },
              {
                transitionSeq: tSeq,
                run_id: runId,
                late: isLate,
                operation: outcome,
                initiator,
              },
            ),
            'applied',
            true,
            null,
          );
        } else {
          const failed = failedWriteError(outcome);
          const code = failed.code ?? failed.kind;
          const actionErr = new ActionError(
            code,
            failed.message,
            itemPhase === 'unknown' ? 'unknown' : 'refused',
            [],
            undefined,
            outcome,
          );
          const tSeq = sameRun
            ? this.recordTransition(entry, {
                kind: itemPhase,
                initiator,
                callId,
                run_id: runId,
                seq: outcome.seq,
                peer,
                name,
                value,
                at_ms: null,
                late: isLate,
                code,
                message: failed.message,
                operation: outcome,
                error: actionErr,
              })
            : entry.transitionSeq;
          finishSettled(
            attachWriteStatusMeta(
              {
                kind: failed.kind,
                message: failed.message,
                code: failed.code,
                seq: outcome.seq,
                value,
                phase: itemPhase,
              },
              {
                transitionSeq: tSeq,
                run_id: runId,
                late: isLate,
                operation: outcome,
                initiator,
              },
            ),
            itemPhase,
            false,
            { code, message: failed.message },
            ownerId,
            false,
            pinnedIncarnation,
            supersededDispatchIncFor(itemPhase),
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
      entry.unsettledOwners.set(ownerId, {
        value,
        peerIncarnation: peerTarget.incarnation,
      });
      const queuedRunId = queued.run_id || entry.session;
      const queuedTSeq =
        this.entries.get(entry.key) === entry
          ? this.recordTransition(entry, {
              kind: 'queued',
              initiator,
              callId,
              run_id: queuedRunId,
              seq,
              peer,
              name,
              value,
              at_ms: null,
              late: false,
              code: null,
              message: null,
              operation: null,
              error: null,
            })
          : entry.transitionSeq;

      let settledSynchronously = false;
      if (typeof queued[ON_SETTLED] === 'function') {
        queued[ON_SETTLED]((outcome) => {
          settledSynchronously = true;
          onSettledOutcome(outcome);
        });
      }

      if (this.entries.get(entry.key) !== entry) return;

      const hasNext = entry.waitQueue.length > 0 || entry.pendingLatest !== null;
      if (hasNext) {
        this.scheduleKey(entry);
        // If the head waiter is blocked on another key (or started as `silentView: true`, which does
        // not overwrite `entry.status` or emit `changed()`), still publish `queued` for this entry.
        const nextSending = entry.sendingOwner as WriteOwner | null;
        if (
          this.entries.get(entry.key) === entry &&
          (nextSending === null || nextSending.silentView === true) &&
          !settledSynchronously
        ) {
          if (claimsView && entry.shownOwnerId === ownerId) {
            entry.status = attachWriteStatusMeta(
              { kind: 'queued', seq, value },
              {
                transitionSeq: queuedTSeq,
                run_id: queuedRunId,
                late: false,
                operation: null,
                initiator,
              },
            );
            entry.statusIncarnation = pinnedIncarnation;
            entry.phase = 'queued';
          }
          this.changed(entry);
        }
        return;
      }
      if (!settledSynchronously) {
        if (claimsView && entry.shownOwnerId === ownerId) {
          entry.status = attachWriteStatusMeta(
            { kind: 'queued', seq, value },
            {
              transitionSeq: queuedTSeq,
              run_id: queuedRunId,
              late: false,
              operation: null,
              initiator,
            },
          );
          entry.statusIncarnation = pinnedIncarnation;
          entry.phase = 'queued';
        }
        this.changed(entry);
      }
    };

    const lowOpts: WriteOptions = {
      targets: { [peer]: copyWriteTargetRef(peerTarget) },
    };
    if (targetCopy) {
      lowOpts.instance = targetCopy.instance;
    }
    if (atMs !== undefined) {
      lowOpts.atMs = atMs;
    }
    if (late !== undefined) {
      lowOpts.late = late;
    }
    if (signal !== undefined) {
      lowOpts.signal = signal;
    }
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
          const actionErr = new ActionError('no-answer', message, 'unknown');
          const tSeq =
            this.entries.get(entry.key) === entry
              ? this.recordTransition(entry, {
                  kind: 'unknown',
                  initiator,
                  callId,
                  run_id: entry.session,
                  seq: null,
                  peer,
                  name,
                  value,
                  at_ms: null,
                  late: false,
                  code: 'no-answer',
                  message,
                  operation: null,
                  error: actionErr,
                })
              : entry.transitionSeq;
          finishSettled(
            attachWriteStatusMeta(
              { kind: 'no-answer', message, code: null, value },
              {
                transitionSeq: tSeq,
                run_id: entry.session,
                late: false,
                operation: null,
                initiator,
              },
            ),
            'unknown',
            false,
            {
              code: 'no-answer',
              message,
            },
          );
        }
      },
    );
  }
}
