import type { AbortSignalLike } from './front-types';
import { Unreadable, readOperationReport, readVariablesReport } from './protocol';
import type { VariableAvailability } from './protocol';
import { lenient } from './protocol/read';
import {
  OperationPeer,
  OperationView,
  VariableInfo,
  VariablePeer,
  VariablesState,
  WriteError,
  WriteTargetRef,
  isObject,
} from './variables-types';
import { failedOutcome } from './write-outcome';

const WRITE_OPTION_FIELDS = new Set([
  'instance',
  'targets',
  'atMs',
  'late',
  'timeoutMs',
  'keepalive',
  'signal',
]);
const WRITE_WAIT_OPTION_FIELDS = new Set(['timeoutMs', 'allowPausedWait', 'signal']);
const FORBIDDEN_TARGET_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Returns true iff `value` is a valid `{ incarnation, connection_id }` write target reference. */
export function isValidWriteTargetRef(value: unknown): value is WriteTargetRef {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (
    keys.length !== 2 ||
    !Object.hasOwn(value, 'incarnation') ||
    !Object.hasOwn(value, 'connection_id')
  ) {
    return false;
  }
  const incarnation = value['incarnation'];
  const connectionId = value['connection_id'];
  return (
    typeof incarnation === 'string' &&
    incarnation.length > 0 &&
    typeof connectionId === 'number' &&
    Number.isSafeInteger(connectionId) &&
    connectionId >= 1
  );
}

/** Value-copies a validated `WriteTargetRef`. */
export function copyWriteTargetRef(target: WriteTargetRef): WriteTargetRef {
  return { incarnation: target.incarnation, connection_id: target.connection_id };
}

/** Value-copies a validated per-peer `WriteTargetRef` map into a fresh plain object. */
export function copyWriteTargets(
  targets: Readonly<Record<string, WriteTargetRef>>,
): Record<string, WriteTargetRef> {
  const out: Record<string, WriteTargetRef> = {};
  for (const [peer, ref] of Object.entries(targets)) {
    Object.defineProperty(out, peer, {
      value: copyWriteTargetRef(ref),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

/**
 * Validates an explicit `targets` map (and optional exact peer-key match against `expectedPeers`),
 * returning a value-copied map or a `WriteError('refused', ..., 'invalid-argument')`.
 */
export function validateWriteTargetsMap(
  targets: unknown,
  expectedPeers?: readonly string[],
): { readonly targets: Record<string, WriteTargetRef> } | { readonly error: WriteError } {
  if (!isObject(targets)) {
    return {
      error: new WriteError(
        'refused',
        'options.targets must be an object mapping peer names to { incarnation, connection_id }',
        'invalid-argument',
      ),
    };
  }
  const out: Record<string, WriteTargetRef> = {};
  const providedPeers = Object.keys(targets);
  for (const peer of providedPeers) {
    if (peer.length === 0 || FORBIDDEN_TARGET_KEYS.has(peer)) {
      return {
        error: new WriteError(
          'refused',
          `options.targets contains an invalid peer name '${peer}'`,
          'invalid-argument',
        ),
      };
    }
    const rawTarget = targets[peer];
    if (!isValidWriteTargetRef(rawTarget)) {
      return {
        error: new WriteError(
          'refused',
          `options.targets['${peer}'] must have non-empty string incarnation and integer connection_id >= 1`,
          'invalid-argument',
        ),
      };
    }
    Object.defineProperty(out, peer, {
      value: copyWriteTargetRef(rawTarget),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (expectedPeers !== undefined) {
    const expectedSet = new Set(expectedPeers);
    for (const peer of expectedSet) {
      if (!Object.hasOwn(out, peer)) {
        return {
          error: new WriteError(
            'refused',
            `options.targets is missing target identity for peer '${peer}'`,
            'invalid-argument',
          ),
        };
      }
    }
    for (const peer of providedPeers) {
      if (!expectedSet.has(peer)) {
        return {
          error: new WriteError(
            'refused',
            `options.targets contains peer '${peer}' which is not present in writes`,
            'invalid-argument',
          ),
        };
      }
    }
  }
  return { targets: out };
}

/** Captures `{ incarnation, connection_id }` for one peer from observed `VariablePeer[]`, or `null` if unavailable. */
export function capturePeerTarget(
  peers: readonly VariablePeer[],
  peerName: string,
): WriteTargetRef | null {
  const peer = peers.find((p) => p.name === peerName);
  if (!peer) return null;
  if (
    typeof peer.incarnation !== 'string' ||
    peer.incarnation.length === 0 ||
    typeof peer.connection_id !== 'number' ||
    !Number.isSafeInteger(peer.connection_id) ||
    peer.connection_id < 1
  ) {
    return null;
  }
  return { incarnation: peer.incarnation, connection_id: peer.connection_id };
}

/** Captures `{ incarnation, connection_id }` for every peer in `peerNames` from observed `VariablePeer[]`. */
export function capturePeerTargets(
  peers: readonly VariablePeer[],
  peerNames: readonly string[],
): { readonly targets: Record<string, WriteTargetRef> } | { readonly missingPeer: string } {
  const out: Record<string, WriteTargetRef> = {};
  for (const peerName of peerNames) {
    if (Object.hasOwn(out, peerName)) continue;
    const captured = capturePeerTarget(peers, peerName);
    if (captured === null) {
      return { missingPeer: peerName };
    }
    Object.defineProperty(out, peerName, {
      value: captured,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return { targets: out };
}

export function isAbortSignalLike(value: unknown): value is AbortSignalLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AbortSignalLike).aborted === 'boolean' &&
    typeof (value as AbortSignalLike).addEventListener === 'function' &&
    typeof (value as AbortSignalLike).removeEventListener === 'function'
  );
}

export function validateWriteOptions(options: unknown): WriteError | null {
  if (options === undefined) return null;
  if (!isObject(options)) {
    return new WriteError('refused', 'the options of write must be an object', 'invalid-argument');
  }
  const unknown = Object.keys(options).filter((k) => !WRITE_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    return new WriteError(
      'refused',
      `the options of write have ${unknown.join(', ')}, which write does not know: the fields are ${[...WRITE_OPTION_FIELDS].join(', ')}`,
      'unknown-field',
    );
  }
  if (options['targets'] !== undefined) {
    const validatedTargets = validateWriteTargetsMap(options['targets']);
    if ('error' in validatedTargets) return validatedTargets.error;
  }
  const atMs = options['atMs'];
  if (atMs !== undefined && (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs < 0)) {
    return new WriteError(
      'refused',
      'options.atMs must be a finite number of milliseconds greater than or equal to 0',
      'invalid-argument',
    );
  }
  const late = options['late'];
  if (late !== undefined && late !== 'reject' && late !== 'apply') {
    return new WriteError(
      'refused',
      "options.late must be 'reject' or 'apply'",
      'invalid-argument',
    );
  }
  const timeoutMs = options['timeoutMs'];
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    return new WriteError(
      'refused',
      'options.timeoutMs must be a finite number of milliseconds greater than 0',
      'invalid-argument',
    );
  }
  const keepalive = options['keepalive'];
  if (keepalive !== undefined && typeof keepalive !== 'boolean') {
    return new WriteError('refused', 'options.keepalive must be true or false', 'invalid-argument');
  }
  const signal = options['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    return new WriteError('refused', 'options.signal must be an AbortSignal', 'invalid-argument');
  }
  return null;
}

export function validateWriteWaitOptions(options: unknown): WriteError | null {
  if (options === undefined) return null;
  if (!isObject(options)) {
    return new WriteError(
      'refused',
      'the options of applied must be an object',
      'invalid-argument',
    );
  }
  const unknown = Object.keys(options).filter((k) => !WRITE_WAIT_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    return new WriteError(
      'refused',
      `the options of applied have ${unknown.join(', ')}, which applied does not know: the fields are ${[...WRITE_WAIT_OPTION_FIELDS].join(', ')}`,
      'unknown-field',
    );
  }
  const timeoutMs = options['timeoutMs'];
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    return new WriteError(
      'refused',
      'options.timeoutMs must be a finite number of milliseconds greater than 0',
      'invalid-argument',
    );
  }
  const allowPausedWait = options['allowPausedWait'];
  if (allowPausedWait !== undefined && typeof allowPausedWait !== 'boolean') {
    return new WriteError(
      'refused',
      'options.allowPausedWait must be true or false',
      'invalid-argument',
    );
  }
  const signal = options['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    return new WriteError('refused', 'options.signal must be an AbortSignal', 'invalid-argument');
  }
  return null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function formatPeerFailureDetail(name: string, peer: OperationPeer): string {
  if (peer.state === 'cancelled' || peer.state === 'rejected') {
    const k = peer.applied_writes;
    if (k === 0) {
      return `${name}: ${peer.state}${peer.reason ? ` (${peer.reason})` : ''}`;
    }
    if (isPositiveInteger(k)) {
      return `${name}: ${peer.state} (${k} applied${peer.reason ? `; ${peer.reason}` : ''})`;
    }
    return `${name}: ${peer.state} (applied count unknown${peer.reason ? `; ${peer.reason}` : ''})`;
  }
  return `${name}: ${peer.state}${peer.reason ? ` (${peer.reason})` : ''}`;
}

export function failedWriteError(outcome: OperationView): WriteError {
  const peerEntries = Object.entries(outcome.peers);
  const reasons = peerEntries
    .filter(([, p]) => p.state !== 'applied')
    .map(([name, p]) => formatPeerFailureDetail(name, p));
  let prefix: string;
  if (failedOutcome(outcome) === 'refused') {
    prefix = `the write (operation ${outcome.seq}) was not applied`;
  } else {
    const peers = peerEntries.map(([, p]) => p);
    const hasPartialApplied = peers.some(
      (p) =>
        p.state === 'applied' ||
        ((p.state === 'cancelled' || p.state === 'rejected') &&
          isPositiveInteger(p.applied_writes)),
    );
    if (outcome.state === 'cancelled') {
      prefix = hasPartialApplied
        ? `the write (operation ${outcome.seq}) was cancelled (partially applied)`
        : `the write (operation ${outcome.seq}) was cancelled (applied count unknown)`;
    } else {
      prefix = hasPartialApplied
        ? `the write (operation ${outcome.seq}) was partially applied`
        : `the write (operation ${outcome.seq}) outcome is unknown (applied count unknown)`;
    }
  }
  return new WriteError(
    'failed',
    `${prefix}: ${reasons.join('; ') || outcome.state}`,
    outcome.state,
    outcome,
  );
}

/** Strictly reads `variables` of a summary. Throws `ProtocolError` on malformed `initial`, `step0_eligible`, or broken members. */
export function readVariables(value: unknown, runId: string | null): VariablesState {
  const summary = readVariablesReport(value, 'variables');
  const peers: VariablePeer[] = [];
  const availability = new Map<string, Map<string, VariableAvailability>>();
  for (const p of summary.peers) {
    const variables: VariableInfo[] = [];
    const states = new Map<string, VariableAvailability>();
    for (const { availability: state, ...info } of p.variables) {
      variables.push(info);
      states.set(info.name, state);
    }
    availability.set(p.name, states);
    peers.push({
      name: p.name,
      connected: p.connected,
      step0_eligible: p.step0_eligible,
      ...(p.incarnation !== undefined ? { incarnation: p.incarnation } : {}),
      ...(p.connection_id !== undefined ? { connection_id: p.connection_id } : {}),
      variables,
    });
  }
  return {
    run_id: runId,
    status: summary.state,
    reason: summary.reason,
    initial: summary.initial,
    peers,
    availability,
    peers_omitted: summary.peers_omitted,
    variables_omitted: summary.variables_omitted,
  };
}

/** Reads an `operation` notification (or one entry of operations in a summary). null if unreadable. */
export function readOperation(value: unknown, runId: string): OperationView | null {
  const u = new Unreadable('operation');
  const report = lenient((v, p) => readOperationReport(v, p, u), null, u)(value, 'operation');
  if (!report) return null;
  const peers: Record<string, OperationPeer> = {};
  for (const [name, p] of Object.entries(report.peers)) {
    peers[name] = {
      state: p.state,
      applied_at_ms: p.applied_at_ms,
      late: p.late,
      reason: p.reason,
      applied_writes: p.applied_writes,
      failed_write: p.failed_write,
    };
  }
  return {
    run_id: runId,
    seq: report.seq,
    state: report.state,
    done: report.done,
    peers,
  };
}
