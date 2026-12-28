// DOM-free single-slot per-peer Start/Stop operation tracker shared by custom Web Components and Angular UI.
// Scoped strictly to the active operation's lifetime (zero cross-tab locks, zero timers, zero persistent state,
// zero automatic retries).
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
import type { WriteValue } from './variable-state';
import {
  capturePeerTarget,
  copyWriteTargetRef,
  type VariablePeer,
  type WriteTargetRef,
} from './variables';

/** Transient operation phase for one peer on this view (never persisted across runs or tabs). */
export type PeerOpPhase = 'idle' | 'starting' | 'stopping' | 'confirming-start' | 'confirming-stop';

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
  runTarget: RunTarget | null;
  linkEpoch: number;
  expectedTarget: WriteTargetRef | null;
  /** Exact `${incarnation}\0${connection_id}` identities observed on WS during this active `starting` request only. */
  observedTargets: Set<string> | null;
  /** Highest `connection_id` observed on WS for this peer during this active `starting` request only. */
  maxObservedConnectionId: number;
  /** True when the pinned stop target was already observed gone on WS during this active `stopping` request. */
  sawTargetGone: boolean;
  problem: PeerOpProblem | null;
  generation: number;
}

const MAX_INFLIGHT_OBSERVED_TARGETS = 64;

function peerTargetKey(target: WriteTargetRef): string {
  return `${target.incarnation}\u0000${target.connection_id}`;
}

function isTargetObservedOrSuperseded(
  live: WriteTargetRef | null,
  expected: WriteTargetRef,
  observedTargets: ReadonlySet<string> | null,
  maxObservedConnectionId: number,
): boolean {
  if (
    live !== null &&
    ((live.incarnation === expected.incarnation && live.connection_id === expected.connection_id) ||
      live.connection_id > expected.connection_id)
  ) {
    return true;
  }
  if (observedTargets !== null && observedTargets.has(peerTargetKey(expected))) {
    return true;
  }
  return maxObservedConnectionId > expected.connection_id;
}

const IDLE_STATE: PeerOpState = Object.freeze({
  phase: 'idle',
  busy: false,
  problem: null,
});

function isRunActiveState(run: string): boolean {
  return run === 'starting' || run === 'waiting' || run === 'running' || run === 'paused';
}

function toPeerProblem(error: unknown): PeerOpProblem {
  if (error instanceof ActionError) {
    return { code: error.code, message: error.message, outcome: error.outcome };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: 'failed', message, outcome: 'unknown' };
}

function findPeer(peers: readonly VariablePeer[], name: string): VariablePeer | undefined {
  return peers.find((p) => p.name === name);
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
 * Prevents rapid duplicate submissions and early-HTTP-reply premature re-submission until
 * WebSocket peer state confirms the transition, the link reconnects, or the run ends/switches.
 */
export function createPeerOpTracker(front: Front): PeerOpTracker {
  const low = tryGetLowClient(front);
  const slots = new Map<string, ActiveSlot>();
  const listeners = new Set<() => void>();
  let closed = false;
  let runGeneration = 0;

  const currentRunTarget = (): RunTarget | null =>
    low?.session.currentTarget() ?? front.status.get().target;
  const currentLinkEpoch = (): number => low?.connection.epoch.get() ?? 0;
  const currentPeers = (): readonly VariablePeer[] =>
    low?.variables.state.get().peers ?? front.peers?.get() ?? [];
  const variablesReady = (): boolean => {
    const lowStatus = low?.variables.state.get().status;
    if (lowStatus !== undefined) return lowStatus === 'ready';
    const status = front.status.get();
    return status.link === 'online' && isRunActiveState(status.run);
  };

  let lastObservedTarget: RunTarget | null = currentRunTarget();

  const emit = (): void => {
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) listener();
    }
  };

  const ensureSlot = (peer: string): ActiveSlot => {
    let slot = slots.get(peer);
    if (!slot) {
      slot = {
        phase: 'idle',
        runTarget: null,
        linkEpoch: currentLinkEpoch(),
        expectedTarget: null,
        observedTargets: null,
        maxObservedConnectionId: 0,
        sawTargetGone: false,
        problem: null,
        generation: runGeneration,
      };
      slots.set(peer, slot);
    }
    return slot;
  };

  const resetInFlightTracking = (slot: ActiveSlot): void => {
    slot.expectedTarget = null;
    slot.observedTargets = null;
    slot.maxObservedConnectionId = 0;
    slot.sawTargetGone = false;
  };

  const isStopConfirmed = (peer: string, stoppedTarget: WriteTargetRef | null): boolean => {
    const entry = findPeer(currentPeers(), peer);
    if (!entry || !entry.connected) return true;
    if (stoppedTarget === null) return false;
    const live = capturePeerTarget(currentPeers(), peer);
    if (live === null) return true;
    return (
      live.incarnation !== stoppedTarget.incarnation ||
      live.connection_id !== stoppedTarget.connection_id
    );
  };

  const reconcile = (): void => {
    if (closed) return;
    const status = front.status.get();
    const target = currentRunTarget();
    const linkEpoch = currentLinkEpoch();
    const active = isRunActiveState(status.run);
    const runChanged =
      !active || (lastObservedTarget !== null && !sameRunTarget(lastObservedTarget, target));
    lastObservedTarget = active ? target : null;

    let changed = false;
    if (runChanged) {
      if (slots.size > 0) {
        runGeneration += 1;
        slots.clear();
        changed = true;
      }
      if (changed) emit();
      return;
    }

    const linkOk = status.link === 'online' && variablesReady();
    const peers = currentPeers();
    for (const [peer, slot] of [...slots]) {
      if (slot.phase === 'starting') {
        if (linkOk && slot.linkEpoch === linkEpoch && sameRunTarget(slot.runTarget, target)) {
          const live = capturePeerTarget(peers, peer);
          if (live !== null) {
            if (slot.observedTargets && slot.observedTargets.size < MAX_INFLIGHT_OBSERVED_TARGETS) {
              slot.observedTargets.add(peerTargetKey(live));
            }
            if (live.connection_id > slot.maxObservedConnectionId) {
              slot.maxObservedConnectionId = live.connection_id;
            }
          }
        }
      } else if (slot.phase === 'stopping') {
        if (
          linkOk &&
          slot.linkEpoch === linkEpoch &&
          sameRunTarget(slot.runTarget, target) &&
          isStopConfirmed(peer, slot.expectedTarget)
        ) {
          slot.sawTargetGone = true;
        }
      } else if (slot.phase === 'confirming-start') {
        const live = capturePeerTarget(peers, peer);
        const confirmed =
          slot.expectedTarget === null
            ? live !== null
            : isTargetObservedOrSuperseded(
                live,
                slot.expectedTarget,
                slot.observedTargets,
                slot.maxObservedConnectionId,
              );
        if (
          !linkOk ||
          slot.linkEpoch !== linkEpoch ||
          !sameRunTarget(slot.runTarget, target) ||
          confirmed
        ) {
          slot.phase = 'idle';
          resetInFlightTracking(slot);
          changed = true;
        }
      } else if (slot.phase === 'confirming-stop') {
        if (
          !linkOk ||
          slot.linkEpoch !== linkEpoch ||
          !sameRunTarget(slot.runTarget, target) ||
          isStopConfirmed(peer, slot.expectedTarget)
        ) {
          slot.phase = 'idle';
          resetInFlightTracking(slot);
          changed = true;
        }
      }
    }
    if (changed) emit();
  };

  const unsubs: (() => void)[] = [];
  unsubs.push(front.status.subscribe(reconcile));
  if (front.peers) unsubs.push(front.peers.subscribe(reconcile));
  if (low?.session.session) unsubs.push(low.session.session.subscribe(reconcile));
  if (low?.variables.state) unsubs.push(low.variables.state.subscribe(reconcile));
  if (low?.connection.epoch) unsubs.push(low.connection.epoch.subscribe(reconcile));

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
      const slot = ensureSlot(peer);
      if (slot.phase !== 'idle') return null;

      const gen = runGeneration;
      const linkEpoch = currentLinkEpoch();
      const targetCopy: RunTarget = { instance: target.instance, run_id: target.run_id };
      slot.phase = 'starting';
      slot.runTarget = targetCopy;
      slot.linkEpoch = linkEpoch;
      slot.expectedTarget = null;
      slot.observedTargets = new Set<string>();
      slot.maxObservedConnectionId = 0;
      slot.sawTargetGone = false;
      slot.problem = null;
      slot.generation = gen;
      emit();

      try {
        const result = await front.run.startPeer(peer, {
          ...options,
          target: targetCopy,
        });
        if (closed || gen !== runGeneration || slots.get(peer) !== slot) return result;
        const expected: WriteTargetRef = {
          incarnation: result.incarnation,
          connection_id: result.connection_id,
        };
        const stillSameContext =
          front.status.get().link === 'online' &&
          variablesReady() &&
          currentLinkEpoch() === linkEpoch &&
          sameRunTarget(currentRunTarget(), targetCopy);
        const live = capturePeerTarget(currentPeers(), peer);
        const alreadyObserved = isTargetObservedOrSuperseded(
          live,
          expected,
          slot.observedTargets,
          slot.maxObservedConnectionId,
        );
        if (!stillSameContext || alreadyObserved) {
          slot.phase = 'idle';
          resetInFlightTracking(slot);
        } else {
          slot.phase = 'confirming-start';
          slot.expectedTarget = expected;
          slot.observedTargets = null;
          slot.maxObservedConnectionId = 0;
        }
        slot.problem = null;
        emit();
        return result;
      } catch (error) {
        if (!closed && gen === runGeneration && slots.get(peer) === slot) {
          slot.phase = 'idle';
          resetInFlightTracking(slot);
          slot.problem = toPeerProblem(error);
          emit();
        }
        throw error;
      }
    },
    async stop(
      peer: string,
      target: RunTarget,
      peerTarget: WriteTargetRef,
      options?: Omit<PeerStopOptions, 'peerTarget'>,
    ): Promise<PeerStopResult | null> {
      if (closed) return null;
      reconcile();
      const slot = ensureSlot(peer);
      if (slot.phase !== 'idle') return null;

      const gen = runGeneration;
      const linkEpoch = currentLinkEpoch();
      const targetCopy: RunTarget = { instance: target.instance, run_id: target.run_id };
      const pinnedPeer = copyWriteTargetRef(peerTarget);
      slot.phase = 'stopping';
      slot.runTarget = targetCopy;
      slot.linkEpoch = linkEpoch;
      slot.expectedTarget = pinnedPeer;
      slot.observedTargets = null;
      slot.maxObservedConnectionId = 0;
      slot.sawTargetGone = false;
      slot.problem = null;
      slot.generation = gen;
      emit();

      try {
        const result = await front.run.stopPeer(peer, {
          ...options,
          target: targetCopy,
          peerTarget: pinnedPeer,
        });
        if (closed || gen !== runGeneration || slots.get(peer) !== slot) return result;
        const stillSameContext =
          front.status.get().link === 'online' &&
          variablesReady() &&
          currentLinkEpoch() === linkEpoch &&
          sameRunTarget(currentRunTarget(), targetCopy);
        if (!stillSameContext || slot.sawTargetGone || isStopConfirmed(peer, pinnedPeer)) {
          slot.phase = 'idle';
          resetInFlightTracking(slot);
        } else {
          slot.phase = 'confirming-stop';
          slot.expectedTarget = pinnedPeer;
          slot.sawTargetGone = false;
        }
        slot.problem = null;
        emit();
        return result;
      } catch (error) {
        if (!closed && gen === runGeneration && slots.get(peer) === slot) {
          slot.phase = 'idle';
          resetInFlightTracking(slot);
          slot.problem = toPeerProblem(error);
          emit();
        }
        throw error;
      }
    },
    clearProblem(peer?: string): void {
      let changed = false;
      if (peer !== undefined) {
        const slot = slots.get(peer);
        if (slot && slot.problem !== null) {
          slot.problem = null;
          changed = true;
        }
      } else {
        for (const slot of slots.values()) {
          if (slot.problem !== null) {
            slot.problem = null;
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
