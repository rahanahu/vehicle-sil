import { ActionError, type AbortSignalLike } from './front-types';
import { sameRunTarget, type RunTarget } from './session';
import type { Reason } from './session-state';
import type { WriteOutcomePhase, WriteStatus, WriteValue } from './variable-state';
import {
  InternalQueuedOperation,
  ON_SETTLED,
  OperationView,
  PARTIAL_QUEUED_TRACKER,
  PartialQueuedTracker,
  TIMER_MAX_MS,
  VariableRef,
  WriteError,
  WriteOptions,
  WriteTargetRef,
  guardedWriteOptions,
  readWriteDispatchHook,
} from './variables-types';
import { capturePeerTargets, copyWriteTargets, validateWriteTargetsMap } from './variables-wire';
import { isEntrySettledInOperation, isSettledPeerState, settleItemPhase } from './write-outcome';
import {
  BinderEnqueueOptions,
  BindingSources,
  COMPOUND_BLOCK_MESSAGE,
  DROPPED_MESSAGE,
  Entry,
  EntrySnapshot,
  ExplicitAdmission,
  SettledViewSnapshot,
  WriteOwner,
  WriteTransitionRecord,
  attachWriteStatusMeta,
  detachPendingLatestAbort,
  keyOf,
} from './variable-binding-types';

export interface ExplicitAdmissionHost {
  readonly sources: BindingSources;
  isDisposing(): boolean;
  isCompoundStepActive(): boolean;
  entriesMap(): Map<string, Entry>;
  syncEntries(): string | null;
  nextEntrySeq(): number;
  ensureEntry(ref: VariableRef): Entry | undefined;
  pruneIfIdle(entry: Entry): void;
  changed(entry: Entry): void;
  scheduleKey(entry: Entry): void;
  recordTransition(entry: Entry, record: Omit<WriteTransitionRecord, 'transitionSeq'>): number;
  restorePendingOwner(entry: Entry): void;
  restoreRolledBackView(snap: EntrySnapshot, settledBehind: SettledViewSnapshot | null): void;
  applySettledView(
    entry: Entry,
    ownerId: number,
    status: WriteStatus,
    phase: WriteOutcomePhase,
    clearProblem: boolean,
    problem: Reason | null,
    restoredOwnerId?: number,
    viewIncarnation?: string | null,
    supersededDispatchIncarnation?: string | null,
  ): void;
  currentPeerIncarnation(peer: string): string | null;
  isSupersededPeerGeneration(peer: string, pinnedIncarnation: string | null | undefined): boolean;
  evaluateFinalGate(
    checkGate: () => ActionError | null,
    signal: AbortSignalLike | undefined,
    pinnedTarget: RunTarget | null,
    expectedSession: string,
    expectedRunEpoch: number,
    expectedLinkEpoch: number,
    deadline?: number,
  ): ActionError | null;
}

/**
 * Coordinates explicit single-key and multi-key Promise-returning write admissions with monotonic
 * `entrySeq`, lexicographical multi-key atomic reservation, pre-transport final gating, and
 * wire-order per-item settlement.
 */
export class ExplicitAdmissionCoordinator {
  constructor(private readonly host: ExplicitAdmissionHost) {}

  enqueueExplicit(
    grouped: Record<string, Record<string, WriteValue>>,
    options: BinderEnqueueOptions,
  ): Promise<InternalQueuedOperation> {
    if (this.host.isDisposing()) {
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
    if (this.host.isCompoundStepActive()) {
      return Promise.reject(new ActionError('step-in-progress', COMPOUND_BLOCK_MESSAGE, 'refused'));
    }

    const session = this.host.syncEntries();
    const runEpoch = this.host.sources.variables.runEpoch();
    const pinnedTarget = options.pinnedTarget
      ? { instance: options.pinnedTarget.instance, run_id: options.pinnedTarget.run_id }
      : null;

    if (
      pinnedTarget !== null &&
      this.host.sources.currentTarget &&
      !sameRunTarget(pinnedTarget, this.host.sources.currentTarget())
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
    // Capture or validate per-peer target bindings ONCE at operation-creation time (never rebind before POST).
    const peerNames = Object.keys(grouped);
    let capturedTargets: Record<string, WriteTargetRef>;
    if (options.writeOptions?.targets !== undefined) {
      const validated = validateWriteTargetsMap(options.writeOptions.targets, peerNames);
      if ('error' in validated) {
        return Promise.reject(
          new ActionError(
            validated.error.code ?? 'invalid-argument',
            validated.error.message,
            'refused',
          ),
        );
      }
      capturedTargets = validated.targets;
    } else {
      const captured = capturePeerTargets(this.host.sources.variables.state.get().peers, peerNames);
      if ('missingPeer' in captured) {
        return Promise.reject(
          new ActionError(
            'missing-target',
            `cannot write to peer '${captured.missingPeer}': missing target identity (incarnation/connection_id)`,
            'refused',
          ),
        );
      }
      capturedTargets = captured.targets;
    }

    // Lexicographical sort guarantees deadlock-free multi-key atomic reservation.
    const keys = [...refsByKey.keys()].sort();
    const ownerId = this.host.nextEntrySeq();
    options.onOwnerAssigned?.(ownerId);

    return new Promise<InternalQueuedOperation>((resolve, reject) => {
      const admission: ExplicitAdmission = {
        ownerId,
        keys,
        refsByKey,
        valuesByKey,
        grouped,
        targets: capturedTargets,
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
        initiator: options.initiator ?? null,
        callId: options.callId ?? null,
        resolve,
        reject,
        onAbort: null,
        cancelWaitTimer: undefined,
        state: 'waiting',
      };

      const entries: Entry[] = [];
      const reconciledEntries: Entry[] = [];
      for (const key of keys) {
        const entry = this.host.ensureEntry(refsByKey.get(key)!);
        if (!entry) {
          reject(new ActionError('not-running', 'there is no run to write to', 'refused'));
          return;
        }
        // Newer explicit write supersedes any older unsent latest value on the same key.
        if (entry.pendingLatest !== null && entry.pendingLatest.entrySeq < ownerId) {
          const oldSeq = entry.pendingLatest.entrySeq;
          detachPendingLatestAbort(entry.pendingLatest);
          entry.pendingLatest = null;
          if (entry.lastOwnerId === oldSeq) {
            if (
              this.host.isSupersededPeerGeneration(
                entry.ref.peer,
                admission.targets[entry.ref.peer]?.incarnation ?? '',
              )
            ) {
              this.host.restorePendingOwner(entry);
            } else {
              entry.pending = null;
              entry.pendingIncarnation = null;
            }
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
          const timer = setTimeout(() => {
            this.cancelWaitingAdmission(
              admission,
              new ActionError('timeout', 'the write timed out before it was sent', 'refused'),
            );
          }, delayMs);
          (timer as { unref?: () => void }).unref?.();
          admission.cancelWaitTimer = () => clearTimeout(timer);
        }
        const toNotify = admission.silentView ? reconciledEntries : entries;
        for (const entry of toNotify) {
          this.host.changed(entry);
        }
      }
    });
  }

  detachAdmissionAbort(admission: ExplicitAdmission): void {
    if (admission.cancelWaitTimer !== undefined) {
      admission.cancelWaitTimer();
      admission.cancelWaitTimer = undefined;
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
    const entriesMap = this.host.entriesMap();
    const affected: Entry[] = [];
    for (const key of admission.keys) {
      const entry = entriesMap.get(key);
      if (!entry) continue;
      const idx = entry.waitQueue.indexOf(admission);
      if (idx >= 0) {
        entry.waitQueue.splice(idx, 1);
        affected.push(entry);
      }
    }
    return affected;
  }

  cancelWaitingAdmission(admission: ExplicitAdmission, error: ActionError): void {
    if (admission.state !== 'waiting') return;
    admission.state = 'done';
    this.detachAdmissionAbort(admission);
    const affected = this.removeAdmissionFromWaitQueues(admission);
    for (const entry of affected) {
      this.host.pruneIfIdle(entry);
    }
    for (const entry of affected) {
      this.host.changed(entry);
    }
    for (const entry of affected) {
      if (this.host.entriesMap().get(entry.key) === entry) {
        this.host.scheduleKey(entry);
      }
    }
    admission.reject(error);
  }

  cancelAllWaitingAdmissions(error: ActionError, clearPendingLatest = false): void {
    const entriesMap = this.host.entriesMap();
    const seen = new Set<ExplicitAdmission>();
    const affected = new Set<Entry>();
    for (const entry of entriesMap.values()) {
      for (const admission of entry.waitQueue) {
        if (admission.state === 'waiting') seen.add(admission);
      }
    }
    // Pass 1: atomically detach waiting admissions and reconcile pendingLatest before any subscriber or rejection runs.
    for (const admission of seen) {
      admission.state = 'done';
      this.detachAdmissionAbort(admission);
      for (const key of admission.keys) {
        const entry = entriesMap.get(key);
        if (!entry) continue;
        const idx = entry.waitQueue.indexOf(admission);
        if (idx >= 0) {
          entry.waitQueue.splice(idx, 1);
          affected.add(entry);
        }
      }
    }
    if (clearPendingLatest) {
      for (const entry of entriesMap.values()) {
        if (entry.pendingLatest !== null) {
          const clearedSeq = entry.pendingLatest.entrySeq;
          const clearedValue = entry.pendingLatest.value;
          const clearedIncarnation = entry.pendingLatest.peerTarget.incarnation || null;
          const clearedInitiator = entry.pendingLatest.initiator;
          const clearedCallId = entry.pendingLatest.callId;
          detachPendingLatestAbort(entry.pendingLatest);
          entry.pendingLatest = null;
          let tSeq = entry.transitionSeq;
          if (!this.host.isDisposing() && error.code !== 'session-changed') {
            tSeq = this.host.recordTransition(entry, {
              kind: 'not-applied',
              initiator: clearedInitiator,
              callId: clearedCallId,
              run_id: entry.session,
              seq: null,
              peer: entry.ref.peer,
              name: entry.ref.name,
              value: clearedValue,
              at_ms: null,
              late: false,
              code: error.code,
              message: DROPPED_MESSAGE,
              operation: null,
              error: new ActionError(error.code, DROPPED_MESSAGE, 'refused'),
            });
          }
          const clearedSuperseded = this.host.isSupersededPeerGeneration(
            entry.ref.peer,
            clearedIncarnation,
          );
          if (entry.sendingOwner === null) {
            if (!clearedSuperseded) {
              entry.pending = null;
              entry.pendingIncarnation = null;
              entry.shownOwnerId = clearedSeq;
              entry.status = attachWriteStatusMeta(
                { kind: 'dropped', message: DROPPED_MESSAGE, value: clearedValue },
                {
                  transitionSeq: tSeq,
                  run_id: entry.session,
                  late: false,
                  operation: null,
                  initiator: clearedInitiator,
                },
              );
              entry.statusIncarnation = clearedIncarnation;
              entry.phase = 'not-applied';
              entry.invalidInfo = undefined;
              entry.problem = null;
              entry.problemIncarnation = null;
            } else if (entry.lastOwnerId === clearedSeq) {
              entry.pending = null;
              entry.pendingIncarnation = null;
            }
            affected.add(entry);
          } else if (entry.lastOwnerId === clearedSeq) {
            entry.pending = null;
            entry.pendingIncarnation = null;
            affected.add(entry);
          }
        }
      }
    }
    for (const entry of affected) {
      this.host.pruneIfIdle(entry);
    }
    // Pass 2: notify subscribers on affected keys in a single atomic pass.
    for (const entry of affected) {
      this.host.changed(entry);
    }
    // Pass 3: reject cancelled admissions.
    for (const admission of seen) {
      admission.reject(error);
    }
  }

  canStartAdmission(admission: ExplicitAdmission): boolean {
    if (admission.state !== 'waiting') return false;
    const entriesMap = this.host.entriesMap();
    for (const key of admission.keys) {
      const entry = entriesMap.get(key);
      if (!entry) return false;
      if (entry.sendingOwner !== null) return false;
      if (entry.waitQueue[0] !== admission) return false;
      if (entry.pendingLatest !== null && entry.pendingLatest.entrySeq < admission.ownerId) {
        return false;
      }
    }
    return true;
  }

  tryStartAdmission(admission: ExplicitAdmission): boolean {
    if (!this.canStartAdmission(admission)) return false;
    this.startExplicitAdmission(admission);
    return true;
  }

  private startExplicitAdmission(admission: ExplicitAdmission): void {
    // Check if stale before touching display state.
    if (
      this.host.syncEntries() !== admission.session ||
      this.host.sources.variables.runEpoch() !== admission.runEpoch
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

    const preNotifyGate = this.host.evaluateFinalGate(
      admission.checkGate,
      admission.signal,
      admission.pinnedTarget,
      admission.session,
      admission.runEpoch,
      this.host.sources.connectionEpoch(),
      admission.deadline,
    );
    if (preNotifyGate) {
      this.cancelWaitingAdmission(admission, preNotifyGate);
      return;
    }

    const entriesMap = this.host.entriesMap();
    const entries: Entry[] = [];
    for (const key of admission.keys) {
      const entry = entriesMap.get(key);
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
      valuesByKey: admission.valuesByKey,
      targets: admission.targets,
      silentView: admission.silentView,
      initiator: admission.initiator,
      callId: admission.callId,
    };

    const pinnedIncByKey = new Map<string, string | null>();
    const dispatchIncByKey = new Map<string, string | null>();
    const startedSupersededByKey = new Map<string, boolean>();
    const claimsViewByKey = new Map<string, boolean>();
    for (const entry of entries) {
      const pinned = admission.targets[entry.ref.peer]?.incarnation || null;
      pinnedIncByKey.set(entry.key, pinned);
      dispatchIncByKey.set(entry.key, this.host.currentPeerIncarnation(entry.ref.peer));
      const startedSuperseded = this.host.isSupersededPeerGeneration(entry.ref.peer, pinned);
      startedSupersededByKey.set(entry.key, startedSuperseded);
      claimsViewByKey.set(entry.key, !admission.silentView && !startedSuperseded);
    }

    const supersededDispatchIncFor = (entry: Entry, itemPhase: WriteOutcomePhase): string | null =>
      startedSupersededByKey.get(entry.key) === true && itemPhase === 'not-applied'
        ? (dispatchIncByKey.get(entry.key) ?? null)
        : null;

    const snapshots: EntrySnapshot[] = entries.map((entry) => ({
      entry,
      status: entry.status,
      statusIncarnation: entry.statusIncarnation,
      phase: entry.phase,
      invalidInfo: entry.invalidInfo,
      shownOwnerId: entry.shownOwnerId,
      problem: entry.problem,
      problemIncarnation: entry.problemIncarnation,
    }));

    const sendLinkEpoch = this.host.sources.connectionEpoch();

    for (const entry of entries) {
      entry.sendingOwner = owner;
      if (claimsViewByKey.get(entry.key)) {
        const val = admission.valuesByKey.get(entry.key)!;
        const pinnedInc = pinnedIncByKey.get(entry.key) ?? null;
        entry.settledBehind = null;
        entry.status = { kind: 'sending', value: val };
        entry.statusIncarnation = pinnedInc;
        entry.phase = 'sending';
        entry.invalidInfo = undefined;
        entry.pending = val;
        entry.pendingIncarnation = pinnedInc;
        entry.lastOwnerId = owner.ownerId;
        entry.shownOwnerId = owner.ownerId;
        entry.problem = null;
        entry.problemIncarnation = null;
      }
    }

    // Broadcast `sending` synchronously; subscribers may re-entrantly close, abort, or switch runs.
    const settledBehindByEntry = new Map<Entry, SettledViewSnapshot | null>();
    if (!admission.silentView) {
      for (const entry of entries) {
        this.host.changed(entry);
      }
      for (const entry of entries) {
        if (claimsViewByKey.get(entry.key)) {
          settledBehindByEntry.set(entry, entry.settledBehind);
          entry.settledBehind = null;
        }
      }
    }

    // Unified Pre-Transport Final Gate: zero re-entry points between this check and transport().
    const finalGateError = this.host.evaluateFinalGate(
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
        if (claimsViewByKey.get(entry.key)) {
          if (entry.shownOwnerId === owner.ownerId) {
            this.host.restoreRolledBackView(snap, settledBehindByEntry.get(entry) ?? null);
          }
          if (entry.lastOwnerId === owner.ownerId) {
            this.host.restorePendingOwner(entry);
          }
        }
        if (this.host.entriesMap().get(entry.key) === entry) {
          this.host.pruneIfIdle(entry);
          sameRunEntries.push(entry);
        }
      }
      // Pass 2: notify subscribers on all affected keys.
      for (const entry of sameRunEntries) {
        this.host.changed(entry);
      }
      // Pass 3: schedule next waiters/latest writes on all affected keys.
      for (const entry of sameRunEntries) {
        if (this.host.entriesMap().get(entry.key) === entry) {
          this.host.scheduleKey(entry);
        }
      }
      admission.reject(finalGateError);
      return;
    }

    this.detachAdmissionAbort(admission);

    const lowOpts: WriteOptions = guardedWriteOptions(
      {
        ...(admission.writeOptions ?? {}),
        targets: copyWriteTargets(admission.targets),
        ...(admission.pinnedTarget ? { instance: admission.pinnedTarget.instance } : {}),
      },
      admission.checkGate,
      readWriteDispatchHook(admission.writeOptions),
    );
    const httpTimeoutMs =
      admission.deadline !== undefined ? Math.max(1, admission.deadline - Date.now()) : undefined;

    const applyOperationToEntry = (entry: Entry, operation: OperationView) => {
      const val = admission.valuesByKey.get(entry.key) ?? null;
      const peerResult = Object.hasOwn(operation.peers, entry.ref.peer)
        ? operation.peers[entry.ref.peer]
        : undefined;
      const itemPhase = settleItemPhase(
        operation,
        entry.ref.peer,
        entry.ref.name,
        admission.wirePeerKeys,
      );
      const runId = operation.run_id || entry.session;
      const late = peerResult?.late ?? false;
      if (itemPhase === 'applied') {
        const atMs = peerResult?.applied_at_ms ?? null;
        const tSeq = this.host.recordTransition(entry, {
          kind: 'applied',
          initiator: admission.initiator,
          callId: admission.callId,
          run_id: runId,
          seq: operation.seq,
          peer: entry.ref.peer,
          name: entry.ref.name,
          value: val!,
          at_ms: atMs,
          late,
          code: null,
          message: null,
          operation,
          error: null,
        });
        this.host.applySettledView(
          entry,
          owner.ownerId,
          attachWriteStatusMeta(
            {
              kind: 'applied',
              at_ms: atMs,
              seq: operation.seq,
              value: val,
            },
            {
              transitionSeq: tSeq,
              run_id: runId,
              late,
              operation,
              initiator: admission.initiator,
            },
          ),
          'applied',
          true,
          null,
          owner.ownerId,
          pinnedIncByKey.get(entry.key) ?? null,
        );
        return;
      }
      const code =
        peerResult && peerResult.state !== 'applied' ? peerResult.state : operation.state;
      let message: string;
      if (peerResult?.state === 'cancelled' && itemPhase === 'unknown') {
        const k = peerResult.applied_writes;
        const peerKeyCount = admission.wirePeerKeys.get(entry.ref.peer)?.length;
        const validPartialCount =
          typeof k === 'number' &&
          Number.isInteger(k) &&
          k > 0 &&
          (peerKeyCount === undefined || k < peerKeyCount);
        const detail = validPartialCount ? `${k} applied` : 'applied count unknown';
        message = peerResult.reason
          ? `cancelled (${detail}; ${peerResult.reason})`
          : `cancelled (${detail})`;
      } else {
        message =
          peerResult?.reason ??
          (itemPhase === 'unknown'
            ? 'write operation outcome unknown'
            : 'write operation did not apply');
      }
      const errOutcome = itemPhase === 'unknown' ? 'unknown' : 'refused';
      const actionErr = new ActionError(code, message, errOutcome, [], undefined, operation);
      const tSeq = this.host.recordTransition(entry, {
        kind: itemPhase,
        initiator: admission.initiator,
        callId: admission.callId,
        run_id: runId,
        seq: operation.seq,
        peer: entry.ref.peer,
        name: entry.ref.name,
        value: val!,
        at_ms: null,
        late,
        code,
        message,
        operation,
        error: actionErr,
      });
      this.host.applySettledView(
        entry,
        owner.ownerId,
        attachWriteStatusMeta(
          { kind: 'failed', message, code, seq: operation.seq, value: val, phase: itemPhase },
          {
            transitionSeq: tSeq,
            run_id: runId,
            late,
            operation,
            initiator: admission.initiator,
          },
        ),
        itemPhase,
        false,
        { code, message },
        owner.ownerId,
        pinnedIncByKey.get(entry.key) ?? null,
        supersededDispatchIncFor(entry, itemPhase),
      );
    };

    const handleSettled = (
      outcome: OperationView | WriteError,
      targetEntries: readonly Entry[] = entries,
    ) => {
      const failure =
        outcome instanceof WriteError && admission.toActionError
          ? admission.toActionError(outcome)
          : null;
      const toNotify: Entry[] = [];
      for (const entry of targetEntries) {
        entry.unsettledOwners.delete(owner.ownerId);
        const sameRun = this.host.entriesMap().get(entry.key) === entry;
        const val = admission.valuesByKey.get(entry.key) ?? null;
        if (claimsViewByKey.get(entry.key) && entry.lastOwnerId === owner.ownerId) {
          entry.pending = null;
          entry.pendingIncarnation = null;
        }
        if (!sameRun) continue;
        if (outcome instanceof WriteError) {
          if (
            outcome.operation !== null &&
            (outcome.kind === 'failed' ||
              (outcome.kind !== 'refused' &&
                isEntrySettledInOperation(outcome.operation, entry.ref.peer)))
          ) {
            applyOperationToEntry(entry, outcome.operation);
          } else {
            const phase = outcome.kind === 'refused' ? 'not-applied' : 'unknown';
            const problem = failure
              ? { code: failure.code, message: failure.message }
              : { code: outcome.code ?? outcome.kind, message: outcome.message };
            const actionErr =
              failure ??
              new ActionError(
                problem.code,
                problem.message,
                phase === 'unknown' ? 'unknown' : 'refused',
                [],
                undefined,
                outcome.operation,
              );
            const runId = outcome.operation?.run_id || entry.session;
            const tSeq = this.host.recordTransition(entry, {
              kind: phase,
              initiator: admission.initiator,
              callId: admission.callId,
              run_id: runId,
              seq: outcome.operation?.seq ?? null,
              peer: entry.ref.peer,
              name: entry.ref.name,
              value: val!,
              at_ms: null,
              late: false,
              code: actionErr.code,
              message: actionErr.message,
              operation: outcome.operation,
              error: actionErr,
            });
            const settledStatus: WriteStatus =
              outcome.kind === 'failed'
                ? {
                    kind: outcome.kind,
                    message: outcome.message,
                    code: outcome.code,
                    seq: outcome.operation?.seq ?? null,
                    value: val,
                    phase,
                  }
                : {
                    kind: outcome.kind,
                    message: outcome.message,
                    code: outcome.code,
                    seq: outcome.operation?.seq ?? null,
                    value: val,
                  };
            this.host.applySettledView(
              entry,
              owner.ownerId,
              attachWriteStatusMeta(settledStatus, {
                transitionSeq: tSeq,
                run_id: runId,
                late: false,
                operation: outcome.operation,
                initiator: admission.initiator,
              }),
              phase,
              false,
              problem,
              owner.ownerId,
              pinnedIncByKey.get(entry.key) ?? null,
              supersededDispatchIncFor(entry, phase),
            );
          }
          toNotify.push(entry);
        } else {
          applyOperationToEntry(entry, outcome);
          toNotify.push(entry);
        }
      }
      for (const entry of toNotify) {
        this.host.changed(entry);
      }
    };

    const trackQueuedEntries = (
      queuedEntries: readonly Entry[],
      seq: number,
      runId: string,
      operation: OperationView | null,
      onSettled:
        ((listener: (outcome: OperationView | WriteError) => void) => () => void) | undefined,
      settledTargets: readonly Entry[] = queuedEntries,
      notifyQueued = true,
    ): boolean => {
      const transitions = new Map<Entry, number>();
      for (const entry of queuedEntries) {
        const val = admission.valuesByKey.get(entry.key)!;
        entry.unsettledOwners.set(owner.ownerId, {
          value: val,
          peerIncarnation: pinnedIncByKey.get(entry.key) ?? '',
        });
        if (this.host.entriesMap().get(entry.key) === entry) {
          transitions.set(
            entry,
            this.host.recordTransition(entry, {
              kind: 'queued',
              initiator: admission.initiator,
              callId: admission.callId,
              run_id: runId,
              seq,
              peer: entry.ref.peer,
              name: entry.ref.name,
              value: val,
              at_ms: null,
              late: false,
              code: null,
              message: null,
              operation,
              error: null,
            }),
          );
        }
      }
      let settledSynchronously = false;
      if (typeof onSettled === 'function') {
        onSettled((outcome) => {
          settledSynchronously = true;
          handleSettled(outcome, settledTargets);
        });
      }
      if (!settledSynchronously) {
        const queuedNotify: Entry[] = [];
        for (const entry of queuedEntries) {
          if (this.host.entriesMap().get(entry.key) !== entry) continue;
          if (claimsViewByKey.get(entry.key) && entry.shownOwnerId === owner.ownerId) {
            entry.status = attachWriteStatusMeta(
              { kind: 'queued', seq, value: admission.valuesByKey.get(entry.key)! },
              {
                transitionSeq: transitions.get(entry) ?? entry.transitionSeq,
                run_id: runId,
                late: false,
                operation,
                initiator: admission.initiator,
              },
            );
            entry.statusIncarnation = pinnedIncByKey.get(entry.key) ?? null;
            entry.phase = 'queued';
          }
          if (notifyQueued) queuedNotify.push(entry);
        }
        for (const entry of queuedNotify) this.host.changed(entry);
      }
      return settledSynchronously;
    };

    let queuedSynced = false;
    const onQueuedSync = (seq: number, queued: InternalQueuedOperation) => {
      if (queuedSynced) return;
      queuedSynced = true;
      admission.state = 'done';
      for (const entry of entries) {
        if (entry.sendingOwner === owner) entry.sendingOwner = null;
      }
      if (!admission.silentView) {
        trackQueuedEntries(
          entries,
          seq,
          queued.run_id || admission.session,
          null,
          queued[ON_SETTLED],
        );
      }
      for (const entry of entries) {
        if (this.host.entriesMap().get(entry.key) === entry) {
          this.host.scheduleKey(entry);
        }
      }
      admission.resolve(queued);
    };

    const requestPromise: Promise<InternalQueuedOperation> = this.host.sources.variables
      .enqueueWithSyncHook
      ? this.host.sources.variables.enqueueWithSyncHook(
          admission.grouped,
          lowOpts,
          onQueuedSync,
          httpTimeoutMs,
        )
      : (this.host.sources.variables.enqueue(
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
        const partialTracker =
          error instanceof WriteError && error.code === 'write-not-queued'
            ? ((error as unknown as Record<symbol, unknown>)[PARTIAL_QUEUED_TRACKER] as
                PartialQueuedTracker | undefined)
            : undefined;
        const partialQueuedEntries: Entry[] = [];
        const partialTrackedEntries: Entry[] = [];
        // Pass 1: atomically release sendingOwner and update view state on ALL keys before any subscriber runs.
        const sameRunEntries: Entry[] = [];
        for (const entry of entries) {
          if (entry.sendingOwner === owner) entry.sendingOwner = null;
          const partialPeer =
            partialTracker && Object.hasOwn(partialTracker.operation.peers, entry.ref.peer)
              ? partialTracker.operation.peers[entry.ref.peer]
              : undefined;
          const isPartialInProgress = Boolean(
            partialTracker && partialPeer !== undefined && !isSettledPeerState(partialPeer.state),
          );
          const isPartialQueued = isPartialInProgress && partialPeer?.state === 'queued';
          if (
            !isPartialQueued &&
            claimsViewByKey.get(entry.key) &&
            entry.lastOwnerId === owner.ownerId
          ) {
            entry.pending = null;
            entry.pendingIncarnation = null;
          }
          const val = admission.valuesByKey.get(entry.key) ?? null;
          if (this.host.entriesMap().get(entry.key) === entry) {
            if (!admission.silentView) {
              if (partialTracker && partialPeer !== undefined) {
                if (isPartialQueued) {
                  partialQueuedEntries.push(entry);
                  partialTrackedEntries.push(entry);
                } else {
                  applyOperationToEntry(entry, partialTracker.operation);
                  if (isPartialInProgress) partialTrackedEntries.push(entry);
                }
              } else if (
                error instanceof WriteError &&
                error.operation !== null &&
                (error.kind === 'failed' ||
                  (error.kind !== 'refused' &&
                    isEntrySettledInOperation(error.operation, entry.ref.peer)))
              ) {
                applyOperationToEntry(entry, error.operation);
              } else if (error instanceof WriteError) {
                const phase = error.kind === 'refused' ? 'not-applied' : 'unknown';
                const errCode = failure ? failure.code : (error.code ?? error.kind);
                const errMsg = failure ? failure.message : error.message;
                const actionErr =
                  failure ??
                  new ActionError(
                    errCode,
                    errMsg,
                    phase === 'unknown' ? 'unknown' : 'refused',
                    [],
                    undefined,
                    error.operation,
                  );
                const runId = error.operation?.run_id || entry.session;
                const tSeq = this.host.recordTransition(entry, {
                  kind: phase,
                  initiator: admission.initiator,
                  callId: admission.callId,
                  run_id: runId,
                  seq: error.operation?.seq ?? null,
                  peer: entry.ref.peer,
                  name: entry.ref.name,
                  value: val!,
                  at_ms: null,
                  late: false,
                  code: actionErr.code,
                  message: actionErr.message,
                  operation: error.operation,
                  error: actionErr,
                });
                const errStatus: WriteStatus =
                  error.kind === 'failed'
                    ? {
                        kind: error.kind,
                        message: error.message,
                        code: error.code,
                        seq: error.operation?.seq ?? null,
                        value: val,
                        phase,
                      }
                    : {
                        kind: error.kind,
                        message: error.message,
                        code: error.code,
                        seq: error.operation?.seq ?? null,
                        value: val,
                      };
                this.host.applySettledView(
                  entry,
                  owner.ownerId,
                  attachWriteStatusMeta(errStatus, {
                    transitionSeq: tSeq,
                    run_id: runId,
                    late: false,
                    operation: error.operation,
                    initiator: admission.initiator,
                  }),
                  phase,
                  false,
                  { code: errCode, message: errMsg },
                  owner.ownerId,
                  pinnedIncByKey.get(entry.key) ?? null,
                  supersededDispatchIncFor(entry, phase),
                );
                if (partialTracker && !partialTracker.operation.done) {
                  partialTrackedEntries.push(entry);
                }
              } else if (failure) {
                const phase = failure.outcome === 'unknown' ? 'unknown' : 'not-applied';
                const runId = failure.operation?.run_id || entry.session;
                const tSeq = this.host.recordTransition(entry, {
                  kind: phase,
                  initiator: admission.initiator,
                  callId: admission.callId,
                  run_id: runId,
                  seq: failure.operation?.seq ?? null,
                  peer: entry.ref.peer,
                  name: entry.ref.name,
                  value: val!,
                  at_ms: null,
                  late: false,
                  code: failure.code,
                  message: failure.message,
                  operation: failure.operation,
                  error: failure,
                });
                this.host.applySettledView(
                  entry,
                  owner.ownerId,
                  attachWriteStatusMeta(
                    {
                      kind: failure.outcome === 'unknown' ? 'no-answer' : 'refused',
                      message: failure.message,
                      code: failure.code,
                      seq: failure.operation?.seq ?? null,
                      value: val,
                    },
                    {
                      transitionSeq: tSeq,
                      run_id: runId,
                      late: false,
                      operation: failure.operation,
                      initiator: admission.initiator,
                    },
                  ),
                  phase,
                  false,
                  { code: failure.code, message: failure.message },
                  owner.ownerId,
                  pinnedIncByKey.get(entry.key) ?? null,
                  supersededDispatchIncFor(entry, phase),
                );
              }
            }
            sameRunEntries.push(entry);
          }
        }
        const partialSettledSync =
          !admission.silentView && partialTracker && partialTrackedEntries.length > 0
            ? trackQueuedEntries(
                partialQueuedEntries,
                partialTracker.seq,
                partialTracker.run_id || admission.session,
                partialTracker.operation,
                partialTracker[ON_SETTLED],
                partialTrackedEntries,
                false,
              )
            : false;
        // Pass 2: notify subscribers on all affected keys.
        if (!admission.silentView) {
          const alreadyNotified = partialSettledSync ? new Set(partialTrackedEntries) : null;
          for (const entry of sameRunEntries) {
            if (!alreadyNotified?.has(entry)) this.host.changed(entry);
          }
        }
        // Pass 3: schedule next waiters/latest writes on all affected keys.
        for (const entry of sameRunEntries) {
          if (this.host.entriesMap().get(entry.key) === entry) {
            this.host.scheduleKey(entry);
          }
        }
        admission.reject(error);
      },
    );
  }
}
