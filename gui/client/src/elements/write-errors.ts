// Internal write-error normalization and outcome helpers for `src/elements/*`.
// Kept inside `src/elements/` so custom elements import runtime values solely from `../index`
// (externalized as `./index.js` by `build-elements.mjs`) without leaking internals in `src/index.ts`.
import { ActionError } from '../index';
import { WriteError } from '../low';
import type {
  Front,
  FrontQueuedOperation,
  FrontWriteOptions,
  OperationPeer,
  OperationView,
  VariableView,
  WriteOutcomePhase,
  WriteValue,
} from '../index';
import type { QueuedOperation } from '../low';

/** Well-known symbol keys shared with `VariableBinder` / `front-range` across bundle boundaries. */
export const WRITE_INITIATOR_SYMBOL = Symbol.for('vehicle-sil.gui-client.write-initiator');
export const WRITE_VIEW_META_SYMBOL = Symbol.for('vehicle-sil.gui-client.write-view-meta');
export const BIND_RANGE_INTERNAL_SYMBOL = Symbol.for('vehicle-sil.gui-client.bind-range-internal');
export const FRONT_ELEMENT_WRITE_SYMBOL = Symbol.for('vehicle-sil.gui-client.front-element-write');
export const QUEUED_ON_SETTLED_SYMBOL = Symbol.for('vehicle-sil.gui-client.queued-on-settled');

/** Internal `Front` bridge for grouped multi-variable element writes (e.g. `<vsil-bus-gates>`). */
export interface FrontElementWriteBridge {
  readonly enqueueGrouped: (
    grouped: Record<string, Record<string, WriteValue>>,
    options?: FrontWriteOptions,
  ) => Promise<FrontQueuedOperation>;
  readonly isCompoundStepActive: () => boolean;
  readonly onCompoundChange: (listener: () => void) => () => void;
}

/** Reads the internal write bridge attached to a real `Front`, or `null` on plain mocks. */
export function readFrontElementWriteBridge(client: Front): FrontElementWriteBridge | null {
  const raw = (client as unknown as Record<symbol, unknown>)[FRONT_ELEMENT_WRITE_SYMBOL];
  return typeof raw === 'object' && raw !== null ? (raw as FrontElementWriteBridge) : null;
}

/** Passive settlement listener attached to real queued operations (WS/disconnect/run-boundary driven, no timeout). */
export type QueuedSettledSubscribe = (
  listener: (outcome: OperationView | ActionError | WriteError) => void,
) => () => void;

/** Reads the passive `ON_SETTLED` subscriber from a real queued operation, or `null` on mocks. */
export function readQueuedOnSettled(
  queued: FrontQueuedOperation | QueuedOperation,
): QueuedSettledSubscribe | null {
  const raw = (queued as unknown as Record<symbol, unknown>)[QUEUED_ON_SETTLED_SYMBOL];
  return typeof raw === 'function' ? (raw as QueuedSettledSubscribe) : null;
}

/** Coordinator-authored write transition read from non-enumerable `VariableView` metadata. */
export interface ElementWriteTransition {
  readonly transitionSeq: number;
  readonly kind: 'queued' | 'applied' | 'not-applied' | 'unknown';
  readonly initiator: symbol | null;
  readonly callId: symbol | null;
  readonly run_id: string;
  readonly seq: number | null;
  readonly peer: string;
  readonly name: string;
  readonly value: WriteValue;
  readonly at_ms: number | null;
  readonly late: boolean;
  readonly code: string | null;
  readonly message: string | null;
  readonly operation: OperationView | null;
  readonly error: ActionError | null;
}

/** Non-enumerable coordinator metadata attached to `VariableView` by `front-variable.ts`. */
export interface ElementViewWriteMeta {
  readonly run_id: string | null;
  readonly transitionSeq: number;
  readonly transitions: readonly ElementWriteTransition[];
  readonly reject?: (message: string, initiator?: symbol | null, value?: WriteValue) => void;
  readonly clearInvalid?: () => void;
}

/** Reads non-enumerable coordinator write metadata from a `VariableView`, or `null` if absent. */
export function readElementViewMeta(
  view: VariableView | null | undefined,
): ElementViewWriteMeta | null {
  if (!view || typeof view !== 'object') return null;
  const raw = (view as unknown as Record<symbol, unknown>)[WRITE_VIEW_META_SYMBOL];
  return typeof raw === 'object' && raw !== null ? (raw as ElementViewWriteMeta) : null;
}

/** Attaches non-enumerable initiator attribution to a write options object without adding enumerable keys. */
export function attachWriteInitiator<T extends object>(
  options: T,
  element: symbol,
  callId?: symbol,
): T {
  Object.defineProperty(options, WRITE_INITIATOR_SYMBOL, {
    value: callId ? { element, callId } : element,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return options;
}

/** Maps a write failure `ActionError` to the 2-way `WriteFailure.phase` (`'not-applied' | 'unknown'`). */
export function failurePhaseOf(
  error: ActionError,
): Extract<WriteOutcomePhase, 'not-applied' | 'unknown'> {
  return error.outcome === 'unknown' ? 'unknown' : 'not-applied';
}

const DEFINITIVELY_ZERO_APPLIED_PEER_STATES: ReadonlySet<string> = new Set([
  'late',
  'invalid',
  'busy',
]);

const PARTIAL_APPLY_CAPABLE_PEER_STATES: ReadonlySet<string> = new Set(['rejected', 'cancelled']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Normalizes a numeric or object `operation` payload to `OperationView | null`,
 * matching `src/write-outcome.ts#normalizeOperationDetail`.
 */
export function normalizeOperationDetail(
  rawOp: unknown,
  fallbackRunId = '',
  fallbackState = 'sent',
): OperationView | null {
  if (typeof rawOp === 'number') {
    if (!Number.isSafeInteger(rawOp) || rawOp < 0) return null;
    return {
      run_id: fallbackRunId,
      seq: rawOp,
      state: fallbackState || 'sent',
      done: false,
      peers: {},
    };
  }
  if (!isPlainObject(rawOp)) return null;
  const seq = rawOp['seq'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return null;
  const rawState = rawOp['state'];
  const state =
    typeof rawState === 'string' && rawState.length > 0 ? rawState : fallbackState || 'unknown';
  const run_id =
    typeof rawOp['run_id'] === 'string' && rawOp['run_id'].length > 0
      ? rawOp['run_id']
      : typeof rawOp['session'] === 'string' && rawOp['session'].length > 0
        ? rawOp['session']
        : fallbackRunId;

  const peers: Record<string, OperationPeer> = {};
  const rawPeers = rawOp['peers'];
  if (isPlainObject(rawPeers)) {
    for (const [peerName, rawPeer] of Object.entries(rawPeers)) {
      if (!isPlainObject(rawPeer)) continue;
      peers[peerName] = {
        state: typeof rawPeer['state'] === 'string' ? rawPeer['state'] : 'unknown',
        applied_at_ms:
          finiteNumberOrNull(rawPeer['applied_at_ms']) ??
          finiteNumberOrNull(rawPeer['appliedAtMs']),
        late: typeof rawPeer['late'] === 'boolean' ? rawPeer['late'] : false,
        reason: typeof rawPeer['reason'] === 'string' ? rawPeer['reason'] : null,
        applied_writes:
          finiteNumberOrNull(rawPeer['applied_writes']) ??
          finiteNumberOrNull(rawPeer['appliedWrites']),
        failed_write:
          finiteNumberOrNull(rawPeer['failed_write']) ?? finiteNumberOrNull(rawPeer['failedWrite']),
      };
    }
  }
  return {
    run_id,
    seq,
    state,
    done: typeof rawOp['done'] === 'boolean' ? rawOp['done'] : false,
    peers,
  };
}

/**
 * Returns `'refused'` ONLY when every peer in a failed operation is definitively 0-applied,
 * matching `src/write-outcome.ts#failedOutcome`.
 */
export function failedOutcome(operation: OperationView | null): 'refused' | 'unknown' {
  if (!operation) return 'unknown';
  if (operation.state === 'unknown' || operation.state === 'mixed') return 'unknown';
  const peers = Object.values(operation.peers);
  if (peers.length === 0) {
    return DEFINITIVELY_ZERO_APPLIED_PEER_STATES.has(operation.state) ? 'refused' : 'unknown';
  }
  for (const peer of peers) {
    if (DEFINITIVELY_ZERO_APPLIED_PEER_STATES.has(peer.state)) {
      continue;
    }
    if (PARTIAL_APPLY_CAPABLE_PEER_STATES.has(peer.state) && peer.applied_writes === 0) {
      continue;
    }
    return 'unknown';
  }
  return 'refused';
}

/**
 * Formats a concise human-readable failure message for a settled non-`applied` operation in
 * custom elements, distinguishing cancelled operations with explicit `0`, positive `applied_writes`,
 * and unknown (`null`) applied count.
 */
export function formatFailedOperationMessage(operation: OperationView): string {
  if (failedOutcome(operation) === 'refused') {
    return `the write (operation ${operation.seq}) did not apply: ${operation.state}`;
  }
  const peers = Object.values(operation.peers);
  const isPositiveCount = (k: number | null): k is number =>
    typeof k === 'number' && Number.isInteger(k) && k > 0;
  const isDefinitivelyZeroPeer = (peer: OperationPeer): boolean =>
    DEFINITIVELY_ZERO_APPLIED_PEER_STATES.has(peer.state) ||
    (PARTIAL_APPLY_CAPABLE_PEER_STATES.has(peer.state) && peer.applied_writes === 0);
  const hasAppliedPeer = peers.some((p) => p.state === 'applied');
  const positivePartialPeers = peers.filter(
    (p) => PARTIAL_APPLY_CAPABLE_PEER_STATES.has(p.state) && isPositiveCount(p.applied_writes),
  );
  const singleExactPositive =
    !hasAppliedPeer &&
    positivePartialPeers.length === 1 &&
    peers.every((p) => p === positivePartialPeers[0] || isDefinitivelyZeroPeer(p));
  if (operation.state === 'cancelled') {
    if (singleExactPositive) {
      return `the write (operation ${operation.seq}) was cancelled (${positivePartialPeers[0]!.applied_writes} applied)`;
    }
    if (hasAppliedPeer || positivePartialPeers.length > 0) {
      return `the write (operation ${operation.seq}) was cancelled (partially applied)`;
    }
    return `the write (operation ${operation.seq}) was cancelled (applied count unknown)`;
  }
  if (hasAppliedPeer || positivePartialPeers.length > 0) {
    if (singleExactPositive) {
      return `the write (operation ${operation.seq}) was partially applied (${positivePartialPeers[0]!.applied_writes} applied): ${operation.state}`;
    }
    return `the write (operation ${operation.seq}) was partially applied: ${operation.state}`;
  }
  return `the write (operation ${operation.seq}) outcome is unknown (applied count unknown): ${operation.state}`;
}

/** Preserves concrete `ActionError` instances and wraps `WriteError` or plain-object rejections cleanly. */
export function toActionError(error: unknown): ActionError {
  if (error instanceof ActionError) return error;
  if (error instanceof WriteError) {
    const outcome =
      error.kind === 'no-answer' || error.kind === 'closed'
        ? 'unknown'
        : error.kind === 'failed'
          ? failedOutcome(error.operation)
          : 'refused';
    return new ActionError(
      error.code ?? error.kind,
      error.message,
      outcome,
      [],
      undefined,
      error.operation,
    );
  }
  const obj = error !== null && typeof error === 'object' ? error : null;
  const rawMessage: unknown = obj ? Reflect.get(obj, 'message') : undefined;
  const message =
    error instanceof Error
      ? error.message
      : typeof rawMessage === 'string' && rawMessage !== ''
        ? rawMessage
        : String(error);
  const code: unknown = obj ? Reflect.get(obj, 'code') : undefined;
  const kind: unknown = obj ? Reflect.get(obj, 'kind') : undefined;
  const outcome: unknown = obj ? Reflect.get(obj, 'outcome') : undefined;
  const rawOperation: unknown = obj ? Reflect.get(obj, 'operation') : undefined;
  const operation = normalizeOperationDetail(rawOperation);
  const resolvedCode =
    typeof code === 'string' && code !== ''
      ? code
      : typeof kind === 'string' && kind !== ''
        ? kind
        : 'error';
  const resolvedOutcome =
    outcome === 'unknown' || kind === 'no-answer' || kind === 'closed'
      ? 'unknown'
      : kind === 'failed'
        ? failedOutcome(operation)
        : 'refused';
  return new ActionError(resolvedCode, message, resolvedOutcome, [], undefined, operation);
}
