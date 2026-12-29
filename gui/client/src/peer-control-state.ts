// DOM-free single-slot per-peer Start/Stop operation tracker shared by custom Web Components and Angular UI.
// Scoped strictly to each active HTTP request's lifetime (zero cross-tab locks, zero timers, zero persistent state,
// zero automatic retries, zero post-response WebSocket confirmation lock).
import { clientErrorSink } from './client';
import { tryGetLowClient } from './front-low';
import {
  ActionError,
  type Front,
  type PeerStartOptions,
  type PeerStartResult,
  type PeerStopOptions,
  type PeerStopResult,
} from './front-types';
import { sameRunTarget, type RunTarget } from './session';
import { runOutcome } from './session-state';
import { callEach, rethrowLater, type ErrorSink } from './values';
import type { WriteValue } from './variable-state';
import { copyWriteTargetRef, type VariablePeer, type WriteTargetRef } from './variables';

/** Transient operation phase for one peer on this view (never persisted across runs or tabs). */
export type PeerOpPhase = 'idle' | 'starting' | 'stopping';

/** Refusal or unknown-outcome diagnostic attached to the last peer operation. */
export interface PeerOpProblem {
  readonly code: string;
  readonly message: string;
  readonly outcome: 'refused' | 'unknown';
}

/** Snapshot of one peer's transient control state on this view. */
export interface PeerOpState {
  readonly phase: PeerOpPhase;
  readonly busy: boolean;
  readonly problem: PeerOpProblem | null;
}

/** Single-slot per-peer Start/Stop coordinator tied to one `Front` view lifetime. */
export interface PeerOpTracker {
  get(peer: string): PeerOpState;
  isBusy(peer: string): boolean;
  subscribe(listener: () => void): () => void;
  start(
    peer: string,
    target: RunTarget,
    options?: PeerStartOptions,
  ): Promise<PeerStartResult | null>;
  stop(
    peer: string,
    target: RunTarget,
    peerTarget: WriteTargetRef,
    options?: Omit<PeerStopOptions, 'peerTarget'>,
  ): Promise<PeerStopResult | null>;
  clearProblem(peer?: string): void;
  close(): void;
}

interface ActiveSlot {
  phase: PeerOpPhase;
  problem: PeerOpProblem | null;
  stopTarget: WriteTargetRef | null;
  opId: number;
}

const IDLE_STATE: PeerOpState = Object.freeze({
  phase: 'idle',
  busy: false,
  problem: null,
});

function isRunActiveState(run: string): boolean {
  return run === 'starting' || run === 'waiting' || run === 'running' || run === 'paused';
}

function copyRunTarget(target: RunTarget | null): RunTarget | null {
  return target ? { instance: target.instance, run_id: target.run_id } : null;
}

function toPeerProblem(error: unknown): PeerOpProblem {
  if (error instanceof ActionError) {
    return { code: error.code, message: error.message, outcome: error.outcome };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: 'failed', message, outcome: 'unknown' };
}

/**
 * Parses compact `"var=value"` entries (newline or comma separated) into `initialInputs`.
 * Booleans (`true`/`false`) and finite numbers are parsed as typed scalars; other non-empty
 * tokens stay strings (for server-side enum name validation). Empty text returns `{ ok: true, inputs: {} }`.
 */
export function parseExplicitInitialInputs(
  rawText: string,
):
  | { readonly ok: true; readonly inputs: Record<string, WriteValue> }
  | { readonly ok: false; readonly message: string } {
  const trimmed = rawText.trim();
  if (trimmed === '') return { ok: true, inputs: {} };
  const parts = trimmed
    .split(/[\n,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const inputs: Record<string, WriteValue> = {};
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0 || eq === part.length - 1) {
      return {
        ok: false,
        message: `invalid input entry '${part}': use variable=value`,
      };
    }
    const key = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (key.length === 0 || rawVal.length === 0) {
      return {
        ok: false,
        message: `invalid input entry '${part}': use variable=value`,
      };
    }
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return {
        ok: false,
        message: `invalid variable name '${key}'`,
      };
    }
    let value: WriteValue;
    if (rawVal === 'true') {
      value = true;
    } else if (rawVal === 'false') {
      value = false;
    } else {
      const n = Number(rawVal);
      if (Number.isFinite(n) && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(rawVal)) {
        value = n === 0 ? 0 : n;
      } else {
        value = rawVal;
      }
    }
    Object.defineProperty(inputs, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return { ok: true, inputs };
}

/**
 * Creates a transient single-slot per-peer Start/Stop operation tracker on `front`.
 * Suppresses rapid duplicate submissions on the same peer while its HTTP request is in flight,
 * returns to `'idle'` as soon as the HTTP response settles (distinguishing `refused` vs `unknown`
 * diagnostics), preserves in-flight tracking across same-run resyncs or temporary target absence,
 * and clears slots on explicit run switch, run end, or `close()` so stale completions never
 * overwrite newer operations or diagnostics.
 */
export function createPeerOpTracker(front: Front): PeerOpTracker {
  const low = tryGetLowClient(front);
  const onError: ErrorSink = (low ? clientErrorSink(low) : undefined) ?? rethrowLater;
  const slots = new Map<string, ActiveSlot>();
  const listeners = new Set<() => void>();
  let closed = false;
  let runGeneration = 0;
  let opSeq = 0;
  let emitVersion = 0;

  const currentRunTarget = (): RunTarget | null =>
    low?.session.currentTarget() ?? front.status.get().target;
  const currentSwitchSeq = (): number | null => (low ? low.session.runSwitchSeq() : null);
  const isCurrentRunActive = (): boolean => {
    const session = low?.session.session.get() ?? null;
    if (session !== null && runOutcome(session) !== 'running') {
      return false;
    }
    return isRunActiveState(front.status.get().run);
  };
  const isCurrentActiveTarget = (target: RunTarget): boolean => {
    if (!isCurrentRunActive()) return false;
    const activeTarget = currentRunTarget();
    return activeTarget !== null && sameRunTarget(activeTarget, target);
  };

  let lastObservedTarget: RunTarget | null = isCurrentRunActive()
    ? copyRunTarget(currentRunTarget())
    : null;
  let lastObservedSwitchSeq: number | null = currentSwitchSeq();

  const emit = (): void => {
    const version = ++emitVersion;
    callEach(listeners, [], onError, () => !closed && emitVersion === version);
  };

  const ensureSlot = (peer: string): ActiveSlot => {
    let slot = slots.get(peer);
    if (!slot) {
      slot = {
        phase: 'idle',
        problem: null,
        stopTarget: null,
        opId: 0,
      };
      slots.set(peer, slot);
    }
    return slot;
  };

  const reconcile = (): void => {
    if (closed) return;
    const target = currentRunTarget();
    const switchSeq = currentSwitchSeq();
    const active = isCurrentRunActive();

    const switchSeqChanged =
      switchSeq !== null && lastObservedSwitchSeq !== null && switchSeq !== lastObservedSwitchSeq;
    const targetSwitched =
      target !== null && lastObservedTarget !== null && !sameRunTarget(lastObservedTarget, target);
    const runChanged = !active || switchSeqChanged || targetSwitched;

    if (active) {
      if (target !== null) {
        lastObservedTarget = { instance: target.instance, run_id: target.run_id };
      } else if (switchSeqChanged) {
        lastObservedTarget = null;
      }
    } else {
      lastObservedTarget = null;
    }
    if (switchSeq !== null) {
      lastObservedSwitchSeq = switchSeq;
    }

    if (runChanged) {
      runGeneration += 1;
      if (slots.size > 0) {
        slots.clear();
        emit();
      }
    }
  };

  const isCurrentSlot = (peer: string, gen: number, slot: ActiveSlot, opId: number): boolean =>
    !closed && gen === runGeneration && slots.get(peer) === slot && slot.opId === opId;

  // A disconnect alone keeps the last diagnostic. Seeing a replacement retires it
  // permanently, even if the replacement leaves before the old HTTP request settles.
  const retireReplacedStops = (peers: readonly VariablePeer[]): void => {
    if (!slots.size) return;
    let changed = false;
    for (const peer of peers) {
      const slot = slots.get(peer.name);
      if (!slot?.stopTarget) continue;
      const replaced =
        (peer.incarnation && peer.incarnation !== slot.stopTarget.incarnation) ||
        (peer.connection_id && peer.connection_id !== slot.stopTarget.connection_id);
      if (!replaced) continue;

      // Suppress the old result without releasing the in-flight slot.
      slot.stopTarget = null;
      if (slot.problem !== null) {
        slot.problem = null;
        changed = true;
      }
    }
    if (changed) emit();
  };

  const unsubs: (() => void)[] = [];
  unsubs.push(front.status.subscribe(reconcile));
  if (front.peers) unsubs.push(front.peers.subscribe(retireReplacedStops));
  if (low?.session.session) unsubs.push(low.session.session.subscribe(reconcile));

  return {
    get(peer: string): PeerOpState {
      const slot = slots.get(peer);
      if (!slot) return IDLE_STATE;
      return {
        phase: slot.phase,
        busy: slot.phase !== 'idle',
        problem: slot.problem,
      };
    },
    isBusy(peer: string): boolean {
      const slot = slots.get(peer);
      return slot !== undefined && slot.phase !== 'idle';
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async start(
      peer: string,
      target: RunTarget,
      options?: PeerStartOptions,
    ): Promise<PeerStartResult | null> {
      if (closed) return null;
      reconcile();
      const existing = slots.get(peer);
      if (existing && existing.phase !== 'idle') return null;

      const targetCopy: RunTarget = { instance: target.instance, run_id: target.run_id };
      if (!isCurrentActiveTarget(targetCopy)) return null;

      const slot = ensureSlot(peer);
      const gen = runGeneration;
      const opId = ++opSeq;
      slot.phase = 'starting';
      slot.stopTarget = null;
      slot.problem = null;
      slot.opId = opId;
      emit();

      reconcile();
      if (!isCurrentSlot(peer, gen, slot, opId)) return null;

      let result: PeerStartResult;
      try {
        result = await front.run.startPeer(peer, {
          ...options,
          target: targetCopy,
        });
      } catch (error) {
        reconcile();
        if (isCurrentSlot(peer, gen, slot, opId)) {
          slot.phase = 'idle';
          slot.problem = toPeerProblem(error);
          emit();
        }
        throw error;
      }
      reconcile();
      if (!isCurrentSlot(peer, gen, slot, opId)) return result;
      slot.phase = 'idle';
      slot.problem = null;
      emit();
      return result;
    },
    async stop(
      peer: string,
      target: RunTarget,
      peerTarget: WriteTargetRef,
      options?: Omit<PeerStopOptions, 'peerTarget'>,
    ): Promise<PeerStopResult | null> {
      if (closed) return null;
      reconcile();
      const existing = slots.get(peer);
      if (existing && existing.phase !== 'idle') return null;

      const targetCopy: RunTarget = { instance: target.instance, run_id: target.run_id };
      if (!isCurrentActiveTarget(targetCopy)) return null;

      const pinnedPeer = copyWriteTargetRef(peerTarget);

      const slot = ensureSlot(peer);
      const gen = runGeneration;
      const opId = ++opSeq;
      slot.phase = 'stopping';
      slot.stopTarget = pinnedPeer;
      slot.problem = null;
      slot.opId = opId;
      if (front.peers) retireReplacedStops(front.peers.get());
      emit();

      reconcile();
      if (!isCurrentSlot(peer, gen, slot, opId)) return null;

      let result: PeerStopResult;
      try {
        result = await front.run.stopPeer(peer, {
          ...options,
          target: targetCopy,
          peerTarget: pinnedPeer,
        });
      } catch (error) {
        reconcile();
        if (isCurrentSlot(peer, gen, slot, opId)) {
          slot.phase = 'idle';
          slot.problem = slot.stopTarget ? toPeerProblem(error) : null;
          emit();
        }
        throw error;
      }
      reconcile();
      if (!isCurrentSlot(peer, gen, slot, opId)) return result;
      slot.phase = 'idle';
      slot.stopTarget = null;
      slot.problem = null;
      emit();
      return result;
    },
    clearProblem(peer?: string): void {
      let changed = false;
      if (peer !== undefined) {
        const slot = slots.get(peer);
        if (slot && slot.problem !== null) {
          slot.problem = null;
          slot.stopTarget = null;
          changed = true;
        }
      } else {
        for (const slot of slots.values()) {
          if (slot.problem !== null) {
            slot.problem = null;
            slot.stopTarget = null;
            changed = true;
          }
        }
      }
      if (changed) emit();
    },
    close(): void {
      if (closed) return;
      closed = true;
      runGeneration += 1;
      slots.clear();
      listeners.clear();
      for (const off of unsubs.splice(0, unsubs.length)) off();
    },
  };
}
