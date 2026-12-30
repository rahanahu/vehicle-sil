// Pure write-outcome, operation-detail normalization, HTTP error classification, and wire-order
// partial-rejection helpers shared across WriteTracker, FrontActions, FrontVariable, VariableBinder,
// and custom elements. Zero runtime class imports so elements bundles never duplicate ActionError/WriteError.
import type { WriteOutcomePhase } from './variable-state';
import type { OperationPeer, OperationView } from './variables-types';

/** Server 503 error codes guaranteed to be pre-send refusals (zero side effects). */
export const PRE_SEND_503_CODES: ReadonlySet<string> = new Set([
  'shutting-down',
  'check-busy',
  'write-busy',
  'launcher-unusable',
  'control-credentials',
  'too-many-connections',
  'codec-unavailable',
]);

/** Settled peer states guaranteed to have applied zero writes. */
const DEFINITIVELY_ZERO_APPLIED_PEER_STATES: ReadonlySet<string> = new Set([
  'late',
  'invalid',
  'busy',
]);

/** Settled peer states that may have applied a partial prefix or an unknown count (`applied_writes`). */
const PARTIAL_APPLY_CAPABLE_PEER_STATES: ReadonlySet<string> = new Set(['rejected', 'cancelled']);

/** True when a peer operation state is terminal (not `sent`, `queued`, or `disconnected`). */
export function isSettledPeerState(state: string | undefined): boolean {
  return state !== undefined && state !== 'sent' && state !== 'queued' && state !== 'disconnected';
}

/**
 * True when `operation` already has a terminal outcome for `peer` (either a settled per-peer entry
 * in `operation.peers`, or `operation.done === true` when `peer` is absent from `operation.peers`).
 */
export function isEntrySettledInOperation(operation: OperationView | null, peer: string): boolean {
  if (!operation) return false;
  if (Object.hasOwn(operation.peers, peer)) {
    return isSettledPeerState(operation.peers[peer]?.state);
  }
  return operation.done;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Normalizes a server error `detail.operation` value — either a non-negative integer sequence number
 * (e.g. HTTP `504` / `502` `{ operation: 42, state: 'sent' }`) or a structured operation object —
 * filling missing or empty `session` / `run_id` from `fallbackRunId`.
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
 * Extracts and normalizes `detail.operation` from a structured server error `detail` payload,
 * propagating `detail.run_id` / `detail.session` and `detail.state` when present.
 */
export function extractOperationFromDetail(
  detail: unknown,
  fallbackRunId = '',
  fallbackState?: string,
): OperationView | null {
  if (!isPlainObject(detail)) return null;
  const detailRunId =
    typeof detail['run_id'] === 'string' && detail['run_id'].length > 0
      ? detail['run_id']
      : typeof detail['session'] === 'string' && detail['session'].length > 0
        ? detail['session']
        : fallbackRunId;
  const detailState =
    typeof detail['state'] === 'string' && detail['state'].length > 0
      ? detail['state']
      : fallbackState;
  return normalizeOperationDetail(detail['operation'], detailRunId, detailState);
}

/**
 * Classifies an HTTP failure on `POST api/write` following `01` §4.1 & `05` §6 precedence:
 * 1. `mutated === true` -> `'no-answer'` (`ActionError.outcome = 'unknown'`), overriding HTTP 4xx.
 * 2. `400 <= status < 500` (with `mutated !== true`), OR `status === 503` with allowlisted
 *    pre-send write code (including `'shutting-down'`, which GUI server `POST /api/write` raises
 *    strictly pre-send in `not_closing()` without `detail`) -> `'refused'`.
 * 3. All other `status >= 500` (`500`, `501`, `502`, non-allowlisted `503`, `504`, `505`, ...)
 *    and `status === 0` -> `'no-answer'`.
 */
export function classifyHttpWriteFailure(
  status: number,
  code: string | null,
  mutated: boolean | null | undefined,
): 'refused' | 'no-answer' {
  if (mutated === true) return 'no-answer';
  if (status >= 400 && status < 500) return 'refused';
  if (status === 503 && code !== null && PRE_SEND_503_CODES.has(code)) {
    return 'refused';
  }
  return 'no-answer';
}

/**
 * Returns `'refused'` ONLY when every peer in a failed operation is definitively 0-applied
 * (`state ∈ {'late', 'invalid', 'busy'}` OR `(state ∈ {'rejected', 'cancelled'} && applied_writes === 0)`).
 * Returns `'unknown'` for `null` operation, `'unknown'`/`'mixed'` overall state, missing/negative/non-integer/positive
 * `applied_writes`, empty `peers` for `rejected`/`cancelled`, or any non-definitive peer state
 * (`sent`, `queued`, `disconnected`, `unknown`, `applied`).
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
 * Formats a concise human-readable failure message for a settled non-`applied` operation,
 * distinguishing cancelled/rejected operations with explicit `0`, positive `applied_writes`,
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

/**
 * Computes the lossless per-item settlement phase (`'applied' | 'not-applied' | 'unknown'`) for
 * `(peer, name)` using the exact serialized wire key order (`Object.keys(grouped[peer])`).
 */
export function settleItemPhase(
  operation: OperationView,
  peer: string,
  name: string,
  wirePeerKeys: ReadonlyMap<string, readonly string[]>,
): Extract<WriteOutcomePhase, 'applied' | 'not-applied' | 'unknown'> {
  const peerResult = Object.hasOwn(operation.peers, peer) ? operation.peers[peer] : undefined;
  if (!peerResult) {
    return operation.state === 'applied' ? 'applied' : 'unknown';
  }
  if (peerResult.state === 'applied') return 'applied';
  if (DEFINITIVELY_ZERO_APPLIED_PEER_STATES.has(peerResult.state)) {
    return 'not-applied';
  }
  if (PARTIAL_APPLY_CAPABLE_PEER_STATES.has(peerResult.state)) {
    const names = wirePeerKeys.get(peer);
    const n = names ? names.length : 0;
    const idx = names ? names.indexOf(name) : -1;
    const k = peerResult.applied_writes;
    if (idx >= 0 && n > 0 && typeof k === 'number' && Number.isInteger(k) && k >= 0 && k < n) {
      return idx < k ? 'applied' : 'not-applied';
    }
    return 'unknown';
  }
  return 'unknown';
}
