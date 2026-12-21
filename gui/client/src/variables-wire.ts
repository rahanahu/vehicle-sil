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
  isObject,
} from './variables-types';
import { failedOutcome } from './write-outcome';

const WRITE_OPTION_FIELDS = new Set([
  'instance',
  'atMs',
  'late',
  'timeoutMs',
  'keepalive',
  'signal',
]);
const WRITE_WAIT_OPTION_FIELDS = new Set(['timeoutMs', 'allowPausedWait', 'signal']);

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
