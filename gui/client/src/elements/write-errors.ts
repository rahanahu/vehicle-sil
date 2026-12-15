// Internal write-error normalization and outcome helpers for `src/elements/*`.
// Kept inside `src/elements/` so custom elements import runtime values solely from `../index`
// (externalized as `./index.js` by `build-elements.mjs`) without leaking internals in `src/index.ts`.
import { ActionError, WriteError } from '../index';
import type { OperationPeer, OperationView } from '../index';

const DEFINITIVELY_ZERO_APPLIED_PEER_STATES: ReadonlySet<string> = new Set([
  'late',
  'cancelled',
  'invalid',
  'busy',
]);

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
    if (peer.state === 'rejected' && peer.applied_writes === 0) {
      continue;
    }
    return 'unknown';
  }
  return 'refused';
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
  const message = error instanceof Error ? error.message : String(error);
  const obj = error !== null && typeof error === 'object' ? error : null;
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
