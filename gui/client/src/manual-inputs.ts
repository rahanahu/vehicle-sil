import type { AbortSignalLike } from './abort-signal';
import { clientErrorSink } from './client';
import { actionError, guardedTimeOptions } from './front-actions';
import { onItsWay } from './front-compose';
import { getLowClient } from './front-low';
import {
  ActionError,
  type Front,
  type FrontQueuedOperation,
  type RunInputPin,
  type StepWindow,
  type TimeActionOptions,
} from './front-types';
import { enqueueFrontVariables, refOf } from './front-variable';
import { sameInputPoint, createRunInputLifetime } from './run-input-lifetime';
import { isRunActive } from './session-state';
import { keyOf } from './variable-binding-types';
import {
  pauseStopPointOf,
  sameEditableSchema,
  validateVariableNumber,
  type WriteValue,
} from './variable-state';
import type { VariableInfo, VariableRef, WriteTargetRef } from './variable-data-types';
import { capturePeerTarget, copyWriteTargetRef } from './variables';
import { Writable, type Readable } from './values';

type InputRef = string | VariableRef;

/**
 * Comparison between a staged edit's pinned peer target and the currently observed peer roster.
 * A `'match'` result reflects only the last observed catalog and does not guarantee write
 * acceptance or ECU application.
 */
export type PendingTargetStatus = 'none' | 'match' | 'mismatch' | 'unknown';

export interface ManualInputs {
  /** Aborts any queued immediate editor writes on screen close. */
  readonly signal: AbortSignalLike;
  /** Notifies when a local edit is buffered/discarded, a staged target status changes, or `busy` changes. */
  readonly changes: Readable<number>;
  /** True while this screen's Step or Resume is in flight, including its write admission. */
  readonly busy: boolean;
  /** Unsent edits were discarded when the simulation left their pause. Cleared on the next edit or advance. */
  readonly discarded: boolean;
  /** Only after confirmed batch receipt and an unsuccessful Step/Resume. Observe via changes. */
  readonly queuedFailure: {
    readonly op: 'step' | 'resume';
    readonly error: ActionError;
    /**
     * Existing `ActionError.outcome` of this screen's follow-up Step/Resume command itself.
     * `'refused'` means only that this screen's time command was refused; it does not guarantee
     * that virtual time stayed unchanged if another screen or scenario advanced.
     * `'unknown'` means the time command's execution outcome is uncertain.
     */
    readonly timeOutcome: ActionError['outcome'];
  } | null;
  capture(): RunInputPin;
  /** Latest unsent edit in this scope. Continue to read measurements from `front.variable(ref)`. */
  pending(ref: InputRef): WriteValue | null;
  /**
   * Compares the peer generation and connection pinned when `ref` was staged against the currently
   * observed peer roster (`'none'` when no unsent edit is staged for `ref` at the current pause).
   * Re-read when `changes`, `front.status`, or `front.peers` updates.
   * Matching does not guarantee that a later write will be accepted or applied by the ECU.
   */
  pendingTarget(ref: InputRef): PendingTargetStatus;
  /**
   * Explicitly discards all unsent edits buffered in this scope at the current pause (including
   * edits for other ECUs in the same scope) without sending requests, advancing time, aborting
   * `signal`, or affecting in-flight, queued, applied, or other screens' operations.
   * Returns `true` if unsent edits were discarded, `false` otherwise.
   */
  discardPending(): boolean;
  /** Buffers at a confirmed pause, or sends a normal latest-value write when editing immediately. */
  write(ref: InputRef, value: WriteValue, pin?: RunInputPin | null): boolean;
  /** Use `running` to continue an existing immediate editor path, including Step-0. */
  stage(
    ref: InputRef,
    value: WriteValue,
    pin?: RunInputPin | null,
  ): 'running' | 'staged' | 'refused';
  step(ms: number, pin?: RunInputPin | null): Promise<StepWindow>;
  resume(pin?: RunInputPin | null): Promise<void>;
  /** Discards local edits and invalidates any pending dispatch from this scope. */
  close(): void;
}

interface Edit {
  readonly ref: VariableRef;
  readonly info: VariableInfo;
  readonly value: WriteValue;
  readonly target: WriteTargetRef;
  targetStatus: PendingTargetStatus;
}

interface Draft {
  readonly pin: RunInputPin;
  readonly pausedAtNs: bigint;
  readonly timeEpoch: number;
  readonly edits: Map<string, Edit>;
}

function acceptsValue(info: VariableInfo, value: WriteValue): boolean {
  if (info.type === 'bool') return typeof value === 'boolean';
  if (info.type === 'enum') {
    return info.enum?.some((item) => value === item.value || value === item.name) ?? false;
  }
  return typeof value === 'number' && 'value' in validateVariableNumber(info, value);
}

/** Create one scope for a screen's ordinary inputs and its Step/Resume controls. */
export function createManualInputs(front: Front): ManualInputs {
  const factory = Object.getOwnPropertyDescriptor(front, Symbol.for('vehicle-sil.manual-factory'))
    ?.value as typeof ownedManualInputs | undefined;
  return (factory ?? ownedManualInputs)(front);
}

export function ownedManualInputs(front: Front): ManualInputs {
  const low = getLowClient(front);
  const lifetime = createRunInputLifetime(low);
  const changes = new Writable<number>(0, Object.is, clientErrorSink(low));
  // Advancing consumes the draft. Its local batch belongs only to that call,
  // even when the screen closes before admission returns.
  let state: 'idle' | Draft | 'advancing' = 'idle';
  let discarded = false;
  let queuedFailure: ManualInputs['queuedFailure'] = null;
  let noticePin: RunInputPin | null = null;
  const scope = new AbortController();
  const closed = () => scope.signal.aborted;

  const notify = () => changes.set(changes.get() + 1);
  const stopPoint = () => {
    const session = low.session.session.get();
    const stop = pauseStopPointOf(session);
    const last = session?.lastCommand;
    if (
      onItsWay(session) ||
      (last?.accepted &&
        last.timeEpoch !== undefined &&
        stop?.timeEpoch != null &&
        last.timeEpoch > stop.timeEpoch)
    )
      return null;
    return stop;
  };
  const active = (
    pin: RunInputPin | null,
  ): pin is RunInputPin & { target: NonNullable<RunInputPin['target']> } =>
    !closed() &&
    pin?.target != null &&
    pin.ready &&
    lifetime.isCurrent(pin) &&
    front.status.get().link === 'online';
  // An ended Run keeps its target. Its input notices must not outlive the active simulation.
  const canShowNotice = (pin: RunInputPin) => {
    const run = front.status.get().run;
    return (
      active(pin) &&
      isRunActive(low.session.session.get()) &&
      (run === 'paused' || run === 'running')
    );
  };
  const atSamePause = (batch: Draft) => {
    if (!active(batch.pin) || front.status.get().run !== 'paused') return false;
    const now = stopPoint();
    return (
      now?.paused === true &&
      now.pausedAtNs === batch.pausedAtNs &&
      now.timeEpoch === batch.timeEpoch
    );
  };
  const reconcile = () => {
    if (typeof state === 'object' && !atSamePause(state)) {
      const { pin } = state;
      state = 'idle';
      if (canShowNotice(pin) && (stopPoint() === null || !sameInputPoint(pin))) {
        discarded = true;
        noticePin = pin;
      }
      notify();
    }
    if (noticePin && !canShowNotice(noticePin)) {
      noticePin = null;
      discarded = false;
      queuedFailure = null;
      notify();
    }
  };
  const evaluatePendingTarget = (draft: Draft, edit: Edit): PendingTargetStatus => {
    const vars = low.variables.state.get();
    if (vars.status !== 'ready' || vars.run_id !== draft.pin.target?.run_id) return 'unknown';
    const livePeer = vars.peers.find((p) => p.name === edit.ref.peer);
    if (!livePeer || !livePeer.connected) return 'unknown';
    const currentTarget = capturePeerTarget(vars.peers, edit.ref.peer);
    if (currentTarget === null) return 'unknown';
    return currentTarget.incarnation === edit.target.incarnation &&
      currentTarget.connection_id === edit.target.connection_id
      ? 'match'
      : 'mismatch';
  };
  const reconcileVariables = () => {
    reconcile();
    if (typeof state !== 'object') return;
    let targetChanged = false;
    for (const edit of state.edits.values()) {
      const next = evaluatePendingTarget(state, edit);
      if (edit.targetStatus !== next) {
        edit.targetStatus = next;
        targetChanged = true;
      }
    }
    if (targetChanged) notify();
  };
  const stops = [
    front.status.subscribe(reconcile),
    low.session.session.subscribe(reconcile),
    low.session.ready.subscribe(reconcile),
    low.connection.epoch.subscribe(reconcile),
    low.variables.state.subscribe(reconcileVariables),
  ];

  const stage = (ref: VariableRef, value: WriteValue, pin: RunInputPin | null) => {
    reconcile();
    if (state === 'advancing' || !active(pin) || !sameInputPoint(pin)) return 'refused';
    const now = stopPoint();
    if (now?.paused === false) {
      if (discarded) {
        discarded = false;
        notify();
      }
      return 'running';
    }
    const { info, can_write: canWrite } = front.variable(ref).get();
    if (now?.holding && info?.role === 'parameter') return 'running';
    if (!canWrite || !info || !acceptsValue(info, value)) return 'refused';
    if (
      !now?.paused ||
      now.pausedAtNs === null ||
      now.timeEpoch === null ||
      front.status.get().run !== 'paused'
    ) {
      return 'refused';
    }
    const peerTarget = capturePeerTarget(low.variables.state.get().peers, ref.peer);
    if (peerTarget === null) return 'refused';
    const key = keyOf(ref);
    if (typeof state === 'object') {
      for (const [existingKey, existingEdit] of state.edits) {
        if (
          existingKey !== key &&
          existingEdit.ref.peer === ref.peer &&
          (existingEdit.target.incarnation !== peerTarget.incarnation ||
            existingEdit.target.connection_id !== peerTarget.connection_id)
        ) {
          return 'refused';
        }
      }
    } else {
      state = { pin, pausedAtNs: now.pausedAtNs, timeEpoch: now.timeEpoch, edits: new Map() };
    }
    const existing = state.edits.get(key);
    if (
      existing?.value !== value ||
      existing.target.incarnation !== peerTarget.incarnation ||
      existing.target.connection_id !== peerTarget.connection_id
    ) {
      discarded = false;
      const entry: Edit = {
        ref,
        info,
        value,
        target: peerTarget,
        targetStatus: 'unknown',
      };
      entry.targetStatus = evaluatePendingTarget(state, entry);
      state.edits.set(key, entry);
      notify();
    }
    return 'staged';
  };

  async function advance<Result>(
    pin: RunInputPin | null,
    name: 'step' | 'resume',
    command: (options: TimeActionOptions) => Promise<Result>,
    ms?: number,
  ): Promise<Result> {
    reconcile();
    if (state === 'advancing')
      throw new ActionError('busy', 'this screen is already advancing time', 'refused');
    if (closed()) throw new ActionError('closed', 'this input screen was closed', 'refused');
    const targetChanged = () =>
      new ActionError('session-changed', 'the target run or connection changed', 'refused');
    if (!active(pin)) throw targetChanged();
    if (!sameInputPoint(pin))
      throw new ActionError('epoch-mismatch', 'input point changed', 'refused');
    const target = pin.target;
    const batch = typeof state === 'object' ? state : null;
    const checkStep = () => {
      if (batch === null || ms === undefined) return null;
      const { min_ms: min, max_ms: max } = front.controls.get().step;
      return ms < min || ms > max
        ? new ActionError(
            'invalid-argument',
            `step needs a duration between ${min} and ${max} ms`,
            'refused',
          )
        : null;
    };
    const checkScope = () => {
      if (closed()) return new ActionError('closed', 'this input screen was closed', 'refused');
      if (!active(pin)) return targetChanged();
      if (!sameInputPoint(pin) || (batch !== null && !atSamePause(batch))) {
        return new ActionError(
          'epoch-mismatch',
          'the simulation advanced from the edited pause point',
          'refused',
        );
      }
      return null;
    };
    const checkBatch = () => {
      const invalid = checkScope() ?? checkStep();
      if (invalid) return invalid;
      if (batch === null) return null;
      const control = front.controls.get()[name];
      if (!control.ok) {
        return new ActionError(
          control.reason?.code ?? 'busy',
          control.reason?.message ?? `cannot ${name} at the edited pause point`,
          'refused',
        );
      }
      for (const edit of batch.edits.values()) {
        const view = front.variable(edit.ref).get();
        if (
          !view.can_write ||
          !view.info ||
          !sameEditableSchema(edit.info, view.info) ||
          !acceptsValue(view.info, edit.value)
        ) {
          return new ActionError(
            view.why?.code ?? 'invalid-argument',
            view.why?.message ??
              `cannot write '${edit.ref.peer}.${edit.ref.name}' at the edited pause point`,
            'refused',
          );
        }
      }
      return null;
    };
    // Reject pre-send invalid time or batch conditions before consuming any local edits.
    const preSendInvalid = checkBatch();
    if (preSendInvalid) throw preSendInvalid;
    // Consume once for dispatch; restore the untouched draft only on a pre-dispatch (0-POST) refusal at the same pause.
    let queued: FrontQueuedOperation | undefined;
    let writeDispatched = false;
    let restoreDraft: Draft | null = null;
    discarded = false;
    queuedFailure = null;
    noticePin = null;
    state = 'advancing';
    try {
      notify();
      if (batch !== null) {
        const writes: Record<string, Record<string, WriteValue>> = Object.create(null);
        const targets: Record<string, WriteTargetRef> = {};
        for (const { ref, value, target: peerTarget } of batch.edits.values()) {
          writes[ref.peer] ??= Object.create(null) as Record<string, WriteValue>;
          writes[ref.peer]![ref.name] = value;
          if (!Object.hasOwn(targets, ref.peer)) {
            Object.defineProperty(targets, ref.peer, {
              value: copyWriteTargetRef(peerTarget),
              enumerable: true,
              configurable: true,
              writable: true,
            });
          }
        }
        queued = await enqueueFrontVariables(
          low,
          writes,
          checkBatch,
          { targets },
          target,
          undefined,
          true,
          () => {
            writeDispatched = true;
          },
        );
      }
      const invalid = checkScope();
      if (invalid) throw invalid;
      return await command(guardedTimeOptions({ target }, checkScope));
    } catch (cause) {
      const err = actionError(cause);
      if (!queued) {
        if (
          batch !== null &&
          !writeDispatched &&
          err.outcome === 'refused' &&
          err.operation === null &&
          atSamePause(batch)
        ) {
          restoreDraft = batch;
        }
        throw cause;
      }
      const { run_id, seq } = queued;
      const operation =
        active(pin) &&
        low.variables.operations.get().find((op) => op.run_id === run_id && op.seq === seq);
      const error = new ActionError(
        err.code,
        err.message,
        'unknown',
        err.findings,
        err.detail,
        operation || { run_id, seq, state: 'queued', done: false, peers: {} },
      );
      if (canShowNotice(pin)) {
        queuedFailure = { op: name, error, timeOutcome: err.outcome };
        noticePin = pin;
      }
      throw error;
    } finally {
      if (!closed()) {
        if (restoreDraft && atSamePause(restoreDraft)) {
          for (const edit of restoreDraft.edits.values()) {
            edit.targetStatus = evaluatePendingTarget(restoreDraft, edit);
          }
          state = restoreDraft;
        } else {
          state = 'idle';
        }
        notify();
      }
    }
  }

  return {
    signal: scope.signal,
    changes,
    get busy() {
      return state === 'advancing';
    },
    get discarded() {
      return discarded;
    },
    get queuedFailure() {
      return queuedFailure;
    },
    capture: lifetime.capture,
    pending(ref) {
      return typeof state === 'object' && atSamePause(state)
        ? (state.edits.get(keyOf(refOf(ref)))?.value ?? null)
        : null;
    },
    pendingTarget(ref) {
      if (typeof state !== 'object' || !atSamePause(state)) return 'none';
      const edit = state.edits.get(keyOf(refOf(ref)));
      return edit ? evaluatePendingTarget(state, edit) : 'none';
    },
    discardPending() {
      reconcile();
      if (typeof state !== 'object') return false;
      state = 'idle';
      notify();
      return true;
    },
    stage: (ref, value, pin = lifetime.capture()) => stage(refOf(ref), value, pin),
    write(ref, value, pin = lifetime.capture()) {
      const resolved = refOf(ref);
      const result = stage(resolved, value, pin);
      if (result === 'refused') return false;
      if (result === 'running' && active(pin)) {
        const variable = front.variable(resolved);
        const { info, can_write: canWrite } = variable.get();
        if (!canWrite || !info || !acceptsValue(info, value)) return false;
        if (capturePeerTarget(low.variables.state.get().peers, resolved.peer) === null) {
          return false;
        }
        variable.writeLatest(value, { target: pin.target, signal: scope.signal });
      }
      return true;
    },
    step(ms, pin = lifetime.capture()) {
      if (!Number.isSafeInteger(ms) || ms <= 0) {
        return Promise.reject(
          new ActionError(
            'invalid-argument',
            'step needs a whole number of milliseconds greater than 0',
            'refused',
          ),
        );
      }
      return advance(pin, 'step', (options) => front.time.step(ms, options), ms);
    },
    resume: (pin = lifetime.capture()) =>
      advance(pin, 'resume', (options) => front.time.resume(options)),
    close() {
      if (closed()) return;
      state = 'idle';
      discarded = false;
      queuedFailure = null;
      noticePin = null;
      scope.abort();
      for (const stop of stops) stop();
      notify();
    },
  };
}
