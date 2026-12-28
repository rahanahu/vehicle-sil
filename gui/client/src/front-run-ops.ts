// Pinned RunHandle operations (v0.13.0 PR4b): `readSnapshot`, `stepAndRead`, and `queryCanWindow`.
// - `readSnapshot`: 1-HTTP GET `/api/runs/{run_id}/snapshot` (never merged into WS state; retained until replaced).
// - `stepAndRead`: 1-HTTP POST `/api/runs/{run_id}/step-and-read` with synchronous non-queued bidirectional
//   exclusion via `VariableBinder`, dual-timeout protection (`timeoutMs + 5_000`), `detail.mutated` precedence,
//   strict 6-key `StepWindow`, and peer-nested `writes` / `staged_writes` projection.
// - `queryCanWindow`: separated CAN/J1939 window query reusing `GuiClient`'s `CanConcurrencyGate` (max 2),
//   exact `bigint` closed/half-open interval conversion, J1939 `observed_at_ns` boundary filter, and non-reject
//   normalization (rejecting only on invalid input or caller `AbortSignal`).
import { isCanSupersededAbort } from './can-concurrency';
import { clientVariableBinder, type GuiClient } from './client';
import { FrontActions, actionError } from './front-actions';
import { validateRunUntilMs } from './time-validation';
import { type Snapshot, linkOf, linkProblem } from './front-compose';
import { isVariableScalar } from './front-staged';
import {
  type AbortSignalLike,
  ActionError,
  type CanFramesWindowFilter,
  type CanJ1939WindowFilter,
  type CanWindowFilter,
  type CanWindowRange,
  type CanWindowResult,
  type ComputedSnapshotReadings,
  type ComputedStepWrites,
  type PeerStartOptions,
  type PeerStartResult,
  type PeerStopOptions,
  type PeerStopResult,
  type PeerTimingMetadata,
  type PropOf,
  type QueryWindowOptions,
  type ReadSnapshotResult,
  type SnapshotReading,
  type StepAndReadInput,
  type StepAndReadResult,
  type StepWindow,
  type StepWriteOutcome,
  type VariableRefMap,
} from './front-types';
import { refOf } from './front-variable';
import type { CloseWaitHook } from './front-wait';
import { HttpError, type HttpRequest, type HttpTransport, attachRequestHooks } from './http';
import {
  type CanFramesQueryParams,
  type CanJ1939MessageItem,
  type CanJ1939MessagesQueryParams,
  type CanQueryFrameItem,
  type CanRequestOptions,
  type PeerStartRequest,
  type PeerStopRequest,
  type RunSnapshotResponse,
  type SnapshotReadingWire,
  type StepAndReadRequest,
  type StepAndReadResponse,
  type StepWriteOutcomeWire,
  type VariableRefInput,
  type WriteTargetRef,
  buildPeerStartPath,
  buildPeerStopPath,
  buildRunSnapshotPath,
  buildStepAndReadPath,
  readPeerStartResponse,
  readPeerStopResponse,
  readRunSnapshotResponse,
  readStepAndReadResponse,
} from './protocol';
import { sameRunTarget, type RunTarget } from './session';
import type { WriteValue } from './variable-state';
import {
  type VariableRef,
  capturePeerTarget,
  capturePeerTargets,
  copyWriteTargetRef,
  isAbortSignalLike,
  isValidWriteTargetRef,
  validateWriteTargetsMap,
} from './variables';
import { normalizeOperationDetail } from './write-outcome';

/** Default server timeout budget for `run.stepAndRead()` in milliseconds. */
export const STEP_AND_READ_TIMEOUT_MS_DEFAULT = 10_000;
/** Maximum server timeout budget for `run.stepAndRead()` in milliseconds. */
export const STEP_AND_READ_TIMEOUT_MS_MAX = 60_000;
/** Default server timeout budget for `startPeer()` / `stopPeer()` in milliseconds. */
export const PEER_CONTROL_TIMEOUT_MS_DEFAULT = 15_000;
/** Maximum server timeout budget for `startPeer()` / `stopPeer()` in milliseconds. */
export const PEER_CONTROL_TIMEOUT_MS_MAX = 60_000;
/** Extra client fetch timeout grace above `timeoutMs` so structured server `504` arrives first. */
export const STEP_AND_READ_FETCH_GRACE_MS = 5_000;
/** Default page limit for `run.queryCanWindow()`. */
export const CAN_WINDOW_DEFAULT_LIMIT = 2_000;

const NS_PER_MS = 1_000_000n;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const QUERY_WINDOW_OPTION_FIELDS: ReadonlySet<string> = new Set(['timeoutMs', 'signal']);
const STEP_AND_READ_OPTION_FIELDS: ReadonlySet<string> = new Set([
  'stepMs',
  'runUntilMs',
  'writes',
  'targets',
  'atMs',
  'late',
  'read',
  'timeoutMs',
  'signal',
]);
const CAN_FRAMES_FILTER_FIELDS: ReadonlySet<string> = new Set([
  'mode',
  'network',
  'networks',
  'canId',
  'canIds',
  'canIdPrefix',
  'extended',
  'rtr',
  'fd',
  'limit',
]);
const CAN_J1939_FILTER_FIELDS: ReadonlySet<string> = new Set([
  'mode',
  'network',
  'networks',
  'pgn',
  'pgns',
  'pgnPrefix',
  'sa',
  'sas',
  'da',
  'das',
  'daKind',
  'transports',
  'statuses',
  'limit',
]);

/** Context supplied by `RunHandleImpl` to pinned Run operations. */
export interface RunOpsContext {
  readonly target: RunTarget;
  readonly low: GuiClient;
  readonly http: HttpTransport;
  readonly actions: FrontActions;
  readonly snapshot: () => Snapshot;
  readonly isClosed: () => boolean;
  readonly makeCloseHook: (message: string, outcome: 'refused' | 'unknown') => CloseWaitHook;
  readonly isReplaced: () => boolean;
  readonly isReadOnlyUnknown: () => boolean;
  readonly isCurrentSession: () => boolean;
  readonly guardActiveMutation: () => ActionError | null;
  readonly getStagedOperationSeqForInitialStep: () => number | null;
  readonly markStagedOperationConsumed: (seq: number) => void;
  readonly getRecordedCan: () => boolean | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function abortedActionError(
  signal: AbortSignalLike | null | undefined,
  fallbackMessage: string,
  outcome: 'refused' | 'unknown',
): ActionError {
  const reason = signal?.reason;
  if (reason instanceof ActionError) return reason;
  const message =
    reason instanceof Error && reason.name !== 'AbortError' && reason.message
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : fallbackMessage;
  return new ActionError('aborted', message, outcome);
}

function nsToMsNumber(ns: bigint | null): number | null {
  if (ns === null) return null;
  return ns % NS_PER_MS === 0n ? Number(ns / NS_PER_MS) : Number(ns) / 1_000_000;
}

function validateQueryWindowOptions(
  rawOptions: unknown,
  label: string,
): QueryWindowOptions | ActionError {
  if (rawOptions === undefined) return {};
  if (!isPlainObject(rawOptions)) {
    return new ActionError(
      'invalid-argument',
      `${label} options must be an object ({ timeoutMs?, signal? })`,
      'refused',
    );
  }
  if ('target' in rawOptions || 'instance' in rawOptions || 'run_id' in rawOptions) {
    return new ActionError(
      'invalid-argument',
      `${label} is permanently bound to its run and does not accept target, instance, or run_id`,
      'refused',
    );
  }
  const unknown = Object.keys(rawOptions).filter((k) => !QUERY_WINDOW_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    return new ActionError(
      'invalid-argument',
      `${label} options have unknown fields: ${unknown.join(', ')}`,
      'refused',
    );
  }
  const signal = rawOptions['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    return new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const timeoutMs = rawOptions['timeoutMs'];
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    return new ActionError(
      'invalid-argument',
      'options.timeoutMs must be a finite number of milliseconds greater than 0',
      'refused',
    );
  }
  return rawOptions as QueryWindowOptions;
}

interface ParsedReadEntry {
  readonly alias: string;
  readonly ref: VariableRef;
  readonly wireRef: string | VariableRefInput;
}

function parseVariableRefMap(
  rawRead: unknown,
  label: string,
): readonly ParsedReadEntry[] | ActionError {
  if (!isPlainObject(rawRead)) {
    return new ActionError(
      'invalid-argument',
      `${label} must be an object mapping aliases to "Peer.variable" or { peer, name }`,
      'refused',
    );
  }
  const entries: ParsedReadEntry[] = [];
  for (const [alias, rawRef] of Object.entries(rawRead)) {
    if (alias.length === 0 || FORBIDDEN_KEYS.has(alias)) {
      return new ActionError('invalid-argument', `invalid read alias '${alias}'`, 'refused');
    }
    if (typeof rawRef === 'string') {
      let ref: VariableRef;
      try {
        ref = refOf(rawRef);
      } catch (err) {
        return err instanceof ActionError
          ? err
          : new ActionError(
              'invalid-argument',
              `invalid variable reference '${rawRef}'`,
              'refused',
            );
      }
      if (FORBIDDEN_KEYS.has(ref.peer) || FORBIDDEN_KEYS.has(ref.name)) {
        return new ActionError(
          'invalid-argument',
          `invalid variable reference '${rawRef}'`,
          'refused',
        );
      }
      entries.push({ alias, ref, wireRef: rawRef });
      continue;
    }
    if (isPlainObject(rawRef)) {
      const keys = Object.keys(rawRef);
      if (keys.length !== 2 || !Object.hasOwn(rawRef, 'peer') || !Object.hasOwn(rawRef, 'name')) {
        return new ActionError(
          'invalid-argument',
          `read['${alias}'] must be "Peer.variable" or { peer, name }`,
          'refused',
        );
      }
      const peer = rawRef['peer'];
      const name = rawRef['name'];
      if (
        typeof peer !== 'string' ||
        peer.length === 0 ||
        typeof name !== 'string' ||
        name.length === 0 ||
        FORBIDDEN_KEYS.has(peer) ||
        FORBIDDEN_KEYS.has(name)
      ) {
        return new ActionError(
          'invalid-argument',
          `read['${alias}'] requires non-empty string peer and name`,
          'refused',
        );
      }
      entries.push({ alias, ref: { peer, name }, wireRef: { peer, name } });
      continue;
    }
    return new ActionError(
      'invalid-argument',
      `read['${alias}'] must be "Peer.variable" or { peer, name }`,
      'refused',
    );
  }
  return entries;
}

interface ParsedWriteEntry {
  readonly flatKey: string;
  readonly peer: string;
  readonly name: string;
  readonly value: WriteValue;
}

function parseStepWrites(rawWrites: unknown):
  | {
      readonly entries: readonly ParsedWriteEntry[];
      readonly wireWrites: Record<string, Record<string, WriteValue>>;
    }
  | ActionError {
  if (!isPlainObject(rawWrites)) {
    return new ActionError(
      'invalid-argument',
      'options.writes must be a flat object mapping "Peer.variable" to a finite number, boolean, or string',
      'refused',
    );
  }
  const entries: ParsedWriteEntry[] = [];
  const wireWrites: Record<string, Record<string, WriteValue>> = {};
  for (const [flatKey, rawValue] of Object.entries(rawWrites)) {
    if (typeof rawValue === 'object' && rawValue !== null) {
      return new ActionError(
        'invalid-argument',
        `nested write object for '${flatKey}' is not supported: pass flat "Peer.variable" keys instead`,
        'refused',
      );
    }
    let ref: VariableRef;
    try {
      ref = refOf(flatKey);
    } catch (err) {
      return err instanceof ActionError
        ? err
        : new ActionError('invalid-argument', `invalid write key '${flatKey}'`, 'refused');
    }
    if (FORBIDDEN_KEYS.has(ref.peer) || FORBIDDEN_KEYS.has(ref.name)) {
      return new ActionError('invalid-argument', `invalid write key '${flatKey}'`, 'refused');
    }
    if (!isVariableScalar(rawValue)) {
      return new ActionError(
        'invalid-argument',
        `value for '${flatKey}' must be a finite number, boolean, or string`,
        'refused',
      );
    }
    entries.push({ flatKey, peer: ref.peer, name: ref.name, value: rawValue });
    let bucket = Object.hasOwn(wireWrites, ref.peer) ? wireWrites[ref.peer] : undefined;
    if (!bucket) {
      bucket = {};
      wireWrites[ref.peer] = bucket;
    }
    bucket[ref.name] = rawValue;
  }
  return { entries, wireWrites };
}

interface SendPinnedHttpHooks {
  readonly preSendCheck?: () => ActionError | null;
  readonly onFail?: (err: ActionError, handedOff: boolean) => void;
}

function sendPinnedHttp<T>(
  ctx: RunOpsContext,
  req: Omit<HttpRequest, 'signal'>,
  read: (body: unknown) => T,
  callerSignal: AbortSignalLike | undefined,
  opLabel: string,
  hooks?: SendPinnedHttpHooks,
): Promise<T> {
  const rejectSync = (err: ActionError): Promise<T> => {
    try {
      hooks?.onFail?.(err, false);
    } finally {
      // Ensure caller always receives the rejected promise even if hook throws.
    }
    return Promise.reject(err);
  };
  if (ctx.isClosed()) {
    return rejectSync(
      new ActionError('closed', `the client was closed before ${opLabel} was sent`, 'refused'),
    );
  }
  if (callerSignal?.aborted) {
    return rejectSync(
      abortedActionError(callerSignal, `${opLabel} was aborted before it was sent`, 'refused'),
    );
  }
  const initialPreSendErr = hooks?.preSendCheck?.();
  if (initialPreSendErr) {
    return rejectSync(initialPreSendErr);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let handedOff = false;
    const reqAc = new AbortController();
    const closeHook = ctx.makeCloseHook(
      `the client was closed before ${opLabel} completed`,
      'unknown',
    );
    let unregisterClose: (() => void) | undefined;

    const cleanup = () => {
      const unreg = unregisterClose;
      unregisterClose = undefined;
      unreg?.();
      if (callerSignal) {
        try {
          callerSignal.removeEventListener('abort', onCallerAbort);
        } catch {
          // Ignore listener cleanup errors.
        }
      }
    };

    const finishErr = (err: ActionError) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        reqAc.abort(err);
      } catch {
        // Ignore transport abort hook errors; public promise already settles cleanly.
      }
      try {
        hooks?.onFail?.(err, handedOff);
      } finally {
        reject(err);
      }
    };

    const onCallerAbort = () => {
      finishErr(
        abortedActionError(
          callerSignal,
          handedOff
            ? `${opLabel} was aborted after being sent`
            : `${opLabel} was aborted before it was sent`,
          handedOff ? 'unknown' : 'refused',
        ),
      );
    };

    const onClose = () => {
      finishErr(
        new ActionError(
          'closed',
          handedOff
            ? `the client was closed before ${opLabel} completed`
            : `the client was closed before ${opLabel} was sent`,
          handedOff ? 'unknown' : 'refused',
        ),
      );
    };

    // Register closeHook BEFORE callerSignal.addEventListener so a synchronous abort or throw
    // inside addEventListener always cleans up closeHook with zero leaks.
    const unreg = closeHook.register(onClose);
    if (settled) {
      unreg();
      return;
    }
    unregisterClose = unreg;

    if (ctx.isClosed()) {
      onClose();
      return;
    }

    try {
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    } catch (err) {
      finishErr(actionError(err, ctx.target.run_id));
      return;
    }

    if (settled) return;
    if (ctx.isClosed()) {
      onClose();
      return;
    }
    if (callerSignal?.aborted) {
      onCallerAbort();
      return;
    }
    const preSendErr = hooks?.preSendCheck?.();
    if (preSendErr) {
      finishErr(preSendErr);
      return;
    }
    if (settled) return;

    try {
      const dispatchReq = attachRequestHooks(
        { ...req, signal: reqAc.signal },
        {
          beforeDispatch: () =>
            settled
              ? new ActionError('aborted', `${opLabel} was aborted before it was sent`, 'refused')
              : (hooks?.preSendCheck?.() ?? null),
          onDispatch: () => {
            handedOff = true;
          },
        },
      );
      ctx.http(dispatchReq, (outcome) => {
        if (settled) return;
        if (!outcome.ok) {
          finishErr(actionError(outcome.error, ctx.target.run_id));
          return;
        }
        let parsed: T;
        try {
          parsed = read(outcome.body);
        } catch (err) {
          finishErr(actionError(err, ctx.target.run_id));
          return;
        }
        settled = true;
        cleanup();
        resolve(parsed);
      });
    } catch (err) {
      finishErr(actionError(err, ctx.target.run_id));
    }
  });
}

// --- 1. `run.readSnapshot(read, options?)` ------------------------------------------------------

function projectRunSnapshotReadings<R extends VariableRefMap>(
  wire: RunSnapshotResponse,
  entries: readonly ParsedReadEntry[],
): { readonly [K in keyof R]: SnapshotReading } {
  const out: Record<string, SnapshotReading> = {};
  for (const { alias, ref } of entries) {
    const { peer, name } = ref;
    if (!Object.hasOwn(wire.peers, peer)) {
      throw new ActionError(
        'snapshot-inconsistent',
        `snapshot response omitted requested peer '${peer}'`,
        'refused',
      );
    }
    const p = wire.peers[peer];
    if (p.status === 'missing') {
      out[alias] = { status: 'missing', peer, name };
      continue;
    }
    const hasAvailability = Object.hasOwn(p.availability, name);
    const hasValue = Object.hasOwn(p.values, name);
    if (!hasAvailability && !hasValue) {
      out[alias] = { status: 'missing', peer, name };
      continue;
    }
    const availability = hasAvailability ? p.availability[name] : 'active';
    const meta: PeerTimingMetadata = {
      virtual_time: p.virtual_time,
      step_ns: p.step_ns,
      step_ms: nsToMsNumber(p.step_ns),
      sample_period_ns: p.sample_period_ns,
      sample_period_ms: nsToMsNumber(p.sample_period_ns),
    };
    if (p.status === 'disconnected') {
      out[alias] = {
        status: 'ecu-disconnected',
        peer,
        name,
        last_value: hasValue ? p.values[name] : null,
        last_sample_ms: p.sample_ms,
        last_sample_ns: p.sample_ns,
        last_sample_seq: p.sample_seq,
        ...meta,
      };
      continue;
    }
    if (p.status === 'not-settled') {
      out[alias] = {
        status: 'not-settled',
        peer,
        name,
        last_value: hasValue ? p.values[name] : null,
        last_sample_ms: p.sample_ms,
        last_sample_ns: p.sample_ns,
        last_sample_seq: p.sample_seq,
        ...meta,
      };
      continue;
    }
    if (p.status === 'waiting') {
      out[alias] = {
        status: 'waiting',
        peer,
        name,
        availability,
        ...meta,
      };
      continue;
    }
    // status === 'observed'
    if (!hasValue || p.sample_ms === null) {
      throw new ActionError(
        'snapshot-inconsistent',
        `snapshot response marked peer '${peer}' observed without a valid sample for '${name}'`,
        'refused',
      );
    }
    out[alias] = {
      status: 'observed',
      peer,
      name,
      value: p.values[name],
      changed: null,
      availability,
      sample_ms: p.sample_ms,
      sample_ns: p.sample_ns,
      sample_seq: p.sample_seq,
      sample_updated: null,
      ...meta,
    };
  }
  return out as { readonly [K in keyof R]: SnapshotReading };
}

function checkReadSnapshotPreSend(ctx: RunOpsContext): ActionError | null {
  if (ctx.isClosed()) {
    return new ActionError(
      'closed',
      'the client was closed before readSnapshot was sent',
      'refused',
    );
  }
  if (ctx.isReplaced()) {
    return new ActionError(
      'session-changed',
      'this run has been replaced by another run: its variable snapshot is no longer retained',
      'refused',
    );
  }
  if (ctx.isReadOnlyUnknown()) {
    const current = ctx.low.session.currentTarget();
    if (current !== null && !sameRunTarget(current, ctx.target)) {
      return new ActionError(
        'session-changed',
        'another run is current on the server: variable snapshots are retained only for the latest run',
        'refused',
      );
    }
  }
  return null;
}

/** Implements `RunHandle.readSnapshot(read, options?)`. */
export function runReadSnapshot<const R extends VariableRefMap>(
  ctx: RunOpsContext,
  read: R,
  rawOptions?: QueryWindowOptions,
): Promise<ReadSnapshotResult<R>> {
  const opts = validateQueryWindowOptions(rawOptions, 'run.readSnapshot');
  if (opts instanceof ActionError) return Promise.reject(opts);
  const parsedEntries = parseVariableRefMap(read, 'read');
  if (parsedEntries instanceof ActionError) return Promise.reject(parsedEntries);

  if (ctx.isClosed()) {
    return Promise.reject(
      new ActionError('closed', 'the client was closed before readSnapshot was sent', 'refused'),
    );
  }
  if (opts.signal?.aborted) {
    return Promise.reject(
      abortedActionError(opts.signal, 'readSnapshot was aborted before it was sent', 'refused'),
    );
  }

  // Variable snapshots are retained only while this run has not been replaced by another run.
  const preCheckErr = checkReadSnapshotPreSend(ctx);
  if (preCheckErr) return Promise.reject(preCheckErr);

  const uniquePeers: string[] = [];
  const seenPeers = new Set<string>();
  for (const entry of parsedEntries) {
    if (!seenPeers.has(entry.ref.peer)) {
      seenPeers.add(entry.ref.peer);
      uniquePeers.push(entry.ref.peer);
    }
  }

  const path = buildRunSnapshotPath(ctx.target.run_id, {
    instance: ctx.target.instance,
    ...(uniquePeers.length > 0 ? { peers: uniquePeers } : {}),
  });

  return sendPinnedHttp<RunSnapshotResponse>(
    ctx,
    {
      method: 'GET',
      path,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    },
    readRunSnapshotResponse,
    opts.signal,
    'readSnapshot',
    { preSendCheck: () => checkReadSnapshotPreSend(ctx) },
  ).then((wire) => {
    if (wire.instance !== ctx.target.instance || wire.run_id !== ctx.target.run_id) {
      throw new ActionError(
        'session-changed',
        `snapshot response targeted (${wire.instance}, ${wire.run_id}) instead of (${ctx.target.instance}, ${ctx.target.run_id})`,
        'refused',
      );
    }
    if (wire.sim_ms === null || wire.sim_ns === null) {
      throw new ActionError(
        'snapshot-inconsistent',
        'snapshot response did not contain a confirmed stop time',
        'refused',
      );
    }
    const readings = projectRunSnapshotReadings<R>(wire, parsedEntries);
    return {
      target: { instance: ctx.target.instance, run_id: ctx.target.run_id },
      run_state: wire.run_state,
      sim_ms: wire.sim_ms,
      sim_ns: wire.sim_ns,
      holding: wire.holding,
      readings,
    };
  });
}

// --- 2. `run.stepAndRead(options)` --------------------------------------------------------------

function projectStepWriteOutcome(
  wire: StepWriteOutcomeWire,
  fallbackValue?: WriteValue,
): StepWriteOutcome {
  const value = (wire.value !== null ? wire.value : (fallbackValue ?? '')) as WriteValue;
  // Never promote unconfirmed TargetStatus::Sent (`peer_state === 'sent'`) to `'queued'`.
  if (wire.peer_state === 'sent') {
    return {
      status: 'unknown',
      peer: wire.peer,
      name: wire.name,
      value,
      seq: wire.seq,
      code: 'sent',
      message: wire.reason ?? 'write has not been queued by the ECU yet',
    };
  }
  if (wire.status === 'applied') {
    return {
      status: 'applied',
      peer: wire.peer,
      name: wire.name,
      value,
      seq: wire.seq,
      applied_at_ms: wire.applied_at_ms,
      late: wire.late,
    };
  }
  if (wire.status === 'queued') {
    return {
      status: 'queued',
      peer: wire.peer,
      name: wire.name,
      value,
      seq: wire.seq,
    };
  }
  if (wire.status === 'not-applied') {
    return {
      status: 'not-applied',
      peer: wire.peer,
      name: wire.name,
      value,
      seq: wire.seq,
      code: wire.peer_state ?? 'not-applied',
      message: wire.reason ?? 'write was not applied',
    };
  }
  return {
    status: 'unknown',
    peer: wire.peer,
    name: wire.name,
    value,
    seq: wire.seq,
    code: wire.peer_state ?? 'unknown',
    message: wire.reason ?? 'write outcome could not be confirmed',
  };
}

function projectSnapshotReadingWire(wire: SnapshotReadingWire): SnapshotReading {
  if (wire.status === 'missing') {
    return {
      status: 'missing',
      peer: wire.peer,
      name: wire.name,
    };
  }
  const meta: PeerTimingMetadata = {
    virtual_time: wire.virtual_time,
    step_ns: wire.step_ns,
    step_ms: wire.step_ms,
    sample_period_ns: wire.sample_period_ns,
    sample_period_ms: wire.sample_period_ms,
  };
  if (wire.status === 'waiting') {
    return {
      status: 'waiting',
      peer: wire.peer,
      name: wire.name,
      availability: wire.availability,
      ...meta,
    };
  }
  if (wire.status === 'ecu-disconnected') {
    return {
      status: 'ecu-disconnected',
      peer: wire.peer,
      name: wire.name,
      last_value: wire.last_value,
      last_sample_ms: wire.last_sample_ms,
      last_sample_ns: wire.last_sample_ns,
      last_sample_seq: wire.last_sample_seq,
      ...meta,
    };
  }
  if (wire.status === 'not-settled') {
    return {
      status: 'not-settled',
      peer: wire.peer,
      name: wire.name,
      last_value: wire.last_value,
      last_sample_ms: wire.last_sample_ms,
      last_sample_ns: wire.last_sample_ns,
      last_sample_seq: wire.last_sample_seq,
      ...meta,
    };
  }
  return {
    status: 'observed',
    peer: wire.peer,
    name: wire.name,
    value: wire.value,
    changed: wire.changed,
    availability: wire.availability,
    sample_ms: wire.sample_ms,
    sample_ns: wire.sample_ns,
    sample_seq: wire.sample_seq,
    sample_updated: wire.sample_updated,
    ...meta,
  };
}

function shouldConsumeStagedOperationOnError(err: ActionError): boolean {
  if (err.outcome === 'refused') {
    return false;
  }
  const detail = isPlainObject(err.detail) ? err.detail : null;
  if (detail !== null) {
    if (detail['mutated'] === false) {
      return false;
    }
    const reason = typeof detail['reason'] === 'string' ? detail['reason'] : null;
    if (reason === 'holding-not-cleared') {
      return false;
    }
    if (detail['time'] != null) {
      return true;
    }
    const phase = typeof detail['phase'] === 'string' ? detail['phase'] : null;
    if (phase === 'validate' || phase === 'write') {
      return false;
    }
    if (
      phase === 'wait-command' &&
      err.code !== 'step-timeout' &&
      reason !== 'step-timeout' &&
      reason !== 'epoch-mismatch'
    ) {
      return false;
    }
    if (phase === 'wait-pause' || phase === 'snapshot' || phase === 'operation') {
      return true;
    }
  }
  return err.outcome === 'unknown';
}

/** Implements `RunHandle.stepAndRead(options)`. */
export function runStepAndRead<const O extends StepAndReadInput>(
  ctx: RunOpsContext,
  rawOptions: O,
): Promise<StepAndReadResult<PropOf<O, 'read'>, PropOf<O, 'writes'>>> {
  if (ctx.isClosed()) {
    return Promise.reject(
      new ActionError('closed', 'the client was closed before stepAndRead was sent', 'refused'),
    );
  }
  if (!isPlainObject(rawOptions)) {
    return Promise.reject(
      new ActionError(
        'invalid-argument',
        'stepAndRead requires an options object with stepMs or runUntilMs',
        'refused',
      ),
    );
  }
  if ('target' in rawOptions || 'instance' in rawOptions || 'run_id' in rawOptions) {
    return Promise.reject(
      new ActionError(
        'invalid-argument',
        'run.stepAndRead is permanently bound to its run and does not accept target, instance, or run_id',
        'refused',
      ),
    );
  }
  const unknown = Object.keys(rawOptions).filter((k) => !STEP_AND_READ_OPTION_FIELDS.has(k));
  if (unknown.length > 0) {
    return Promise.reject(
      new ActionError(
        'invalid-argument',
        `stepAndRead options contain unknown fields: ${unknown.join(', ')}`,
        'refused',
      ),
    );
  }

  const signal = rawOptions['signal'] as AbortSignalLike | undefined;
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    return Promise.reject(
      new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused'),
    );
  }
  if (signal?.aborted) {
    return Promise.reject(
      abortedActionError(signal, 'stepAndRead was aborted before it was sent', 'refused'),
    );
  }

  const stepMs = rawOptions['stepMs'];
  const runUntilMs = rawOptions['runUntilMs'];
  const hasStepMs = stepMs !== undefined;
  const hasRunUntilMs = runUntilMs !== undefined;
  if (hasStepMs === hasRunUntilMs) {
    return Promise.reject(
      new ActionError(
        'invalid-argument',
        'stepAndRead requires exactly one of stepMs or runUntilMs',
        'refused',
      ),
    );
  }
  const stepMsMax = ctx.low.limits.get().step_ms_max;
  if (hasStepMs) {
    if (typeof stepMs !== 'number' || !Number.isSafeInteger(stepMs) || stepMs < 1) {
      return Promise.reject(
        new ActionError(
          'invalid-argument',
          'options.stepMs must be a positive safe integer number of milliseconds',
          'refused',
        ),
      );
    }
    if (stepMsMax > 0 && stepMs > stepMsMax) {
      return Promise.reject(
        new ActionError(
          'invalid-argument',
          `options.stepMs (${stepMs}) exceeds server maximum (${stepMsMax} ms)`,
          'refused',
        ),
      );
    }
  }
  if (hasRunUntilMs) {
    const checked = validateRunUntilMs(runUntilMs, stepMsMax, 'options.runUntilMs');
    if (!checked.ok) {
      return Promise.reject(new ActionError('invalid-argument', checked.message, 'refused'));
    }
  }

  const rawTimeoutMs = rawOptions['timeoutMs'];
  let timeoutMs = STEP_AND_READ_TIMEOUT_MS_DEFAULT;
  if (rawTimeoutMs !== undefined) {
    if (
      typeof rawTimeoutMs !== 'number' ||
      !Number.isSafeInteger(rawTimeoutMs) ||
      rawTimeoutMs < 1 ||
      rawTimeoutMs > STEP_AND_READ_TIMEOUT_MS_MAX
    ) {
      return Promise.reject(
        new ActionError(
          'invalid-argument',
          `options.timeoutMs must be an integer between 1 and ${STEP_AND_READ_TIMEOUT_MS_MAX}`,
          'refused',
        ),
      );
    }
    timeoutMs = rawTimeoutMs;
  }

  const rawWrites = rawOptions['writes'];
  let parsedWrites: readonly ParsedWriteEntry[] = [];
  let wireWrites: Record<string, Record<string, WriteValue>> | undefined;
  if (rawWrites !== undefined) {
    const parsed = parseStepWrites(rawWrites);
    if (parsed instanceof ActionError) return Promise.reject(parsed);
    parsedWrites = parsed.entries;
    if (parsed.entries.length > 0) {
      wireWrites = parsed.wireWrites;
    }
  }

  const rawTargets = rawOptions['targets'];
  let wireTargets: Record<string, WriteTargetRef> | undefined;
  if (rawTargets !== undefined) {
    if (wireWrites === undefined) {
      return Promise.reject(
        new ActionError('invalid-argument', 'options.targets requires non-empty writes', 'refused'),
      );
    }
    const validatedTargets = validateWriteTargetsMap(rawTargets, Object.keys(wireWrites));
    if ('error' in validatedTargets) {
      return Promise.reject(
        new ActionError(
          validatedTargets.error.code ?? 'invalid-argument',
          validatedTargets.error.message,
          'refused',
        ),
      );
    }
    wireTargets = validatedTargets.targets;
  }

  const atMs = rawOptions['atMs'];
  if (atMs !== undefined) {
    if (typeof atMs !== 'number' || !Number.isSafeInteger(atMs) || atMs < 0) {
      return Promise.reject(
        new ActionError(
          'invalid-argument',
          'options.atMs must be a non-negative safe integer number of milliseconds',
          'refused',
        ),
      );
    }
    if (parsedWrites.length === 0) {
      return Promise.reject(
        new ActionError('invalid-argument', 'options.atMs requires non-empty writes', 'refused'),
      );
    }
  }

  const late = rawOptions['late'];
  if (late !== undefined && late !== 'reject' && late !== 'apply') {
    return Promise.reject(
      new ActionError('invalid-argument', 'options.late must be "reject" or "apply"', 'refused'),
    );
  }

  const rawRead = rawOptions['read'];
  let wireRead: Record<string, string | VariableRefInput> | undefined;
  if (rawRead !== undefined) {
    const parsed = parseVariableRefMap(rawRead, 'options.read');
    if (parsed instanceof ActionError) return Promise.reject(parsed);
    if (parsed.length > 0) {
      wireRead = {};
      for (const entry of parsed) {
        wireRead[entry.alias] = entry.wireRef;
      }
    }
  }

  const checkStepPreSend = (): ActionError | null => {
    if (ctx.isClosed()) {
      return new ActionError(
        'closed',
        'the client was closed before stepAndRead was sent',
        'refused',
      );
    }
    const guardErr = ctx.guardActiveMutation();
    if (guardErr) return guardErr;
    const snap = ctx.snapshot();
    const link = linkOf(snap);
    if (link === 'rejected' || link === 'incompatible') {
      const why = linkProblem(snap);
      return new ActionError(link, why?.message ?? link, 'refused');
    }
    if (link !== 'online') {
      const why = linkProblem(snap);
      return new ActionError('offline', why?.message ?? 'offline', 'refused');
    }
    // Bidirectional non-queued exclusion: reject immediately (0 HTTP) if a standalone time advance
    // is already in progress.
    if (ctx.actions.hasActiveTimeAdvance()) {
      return new ActionError(
        'busy',
        'a time advance operation is already in progress: wait for it to finish',
        'refused',
      );
    }
    return null;
  };

  const preCheckErr = checkStepPreSend();
  if (preCheckErr) return Promise.reject(preCheckErr);

  // Capture per-peer target identity ONCE at invocation time (before acquiring compound lock /
  // notifying subscribers, so a peer restart during lock acquisition cannot silently rebind).
  if (wireWrites !== undefined && wireTargets === undefined) {
    const captured = capturePeerTargets(
      ctx.low.variables.state.get().peers,
      Object.keys(wireWrites),
    );
    if ('missingPeer' in captured) {
      return Promise.reject(
        new ActionError(
          'missing-target',
          `cannot write to peer '${captured.missingPeer}': missing target identity (incarnation/connection_id)`,
          'refused',
        ),
      );
    }
    wireTargets = captured.targets;
  }

  const binder = clientVariableBinder(ctx.low);
  const compoundToken = binder ? binder.beginCompoundStep(ctx.target) : Symbol('compound-step');
  if (compoundToken === null) {
    return Promise.reject(
      new ActionError(
        'busy',
        'a normal write admission or another step-and-read operation is already in progress',
        'refused',
      ),
    );
  }

  const releaseCompound = () => {
    binder?.endCompoundStep(compoundToken);
  };

  // Re-check synchronously after binder.beginCompoundStep() notified subscribers (reentry safety).
  if (ctx.isClosed()) {
    releaseCompound();
    return Promise.reject(
      new ActionError('closed', 'the client was closed before stepAndRead was sent', 'refused'),
    );
  }
  if (signal?.aborted) {
    releaseCompound();
    return Promise.reject(
      abortedActionError(signal, 'stepAndRead was aborted before it was sent', 'refused'),
    );
  }
  const postAcquireErr = checkStepPreSend();
  if (postAcquireErr) {
    releaseCompound();
    return Promise.reject(postAcquireErr);
  }

  const stagedOperationSeq = ctx.getStagedOperationSeqForInitialStep();
  const body: StepAndReadRequest = {
    instance: ctx.target.instance,
    ...(hasStepMs ? { step_ms: stepMs as number } : { run_until_ms: runUntilMs as number }),
    ...(wireWrites !== undefined ? { writes: wireWrites, targets: wireTargets! } : {}),
    ...(atMs !== undefined ? { at_ms: atMs as number } : {}),
    ...(late !== undefined ? { late: late as 'reject' | 'apply' } : {}),
    ...(wireRead !== undefined ? { read: wireRead } : {}),
    ...(stagedOperationSeq !== null ? { staged_operation_seq: stagedOperationSeq } : {}),
    timeout_ms: timeoutMs,
  };

  // Client fetch timeout is always `timeoutMs + 5_000` so structured server `504 step-timeout` wins.
  const fetchTimeoutMs = timeoutMs + STEP_AND_READ_FETCH_GRACE_MS;

  return sendPinnedHttp<StepAndReadResponse>(
    ctx,
    {
      method: 'POST',
      path: buildStepAndReadPath(ctx.target.run_id),
      body,
      timeoutMs: fetchTimeoutMs,
    },
    readStepAndReadResponse,
    signal,
    'stepAndRead',
    {
      preSendCheck: checkStepPreSend,
      onFail: (err, handedOff) => {
        if (handedOff && stagedOperationSeq !== null && shouldConsumeStagedOperationOnError(err)) {
          ctx.markStagedOperationConsumed(stagedOperationSeq);
        }
        releaseCompound();
      },
    },
  )
    .then((wire) => {
      if (wire.instance !== ctx.target.instance || wire.run_id !== ctx.target.run_id) {
        throw new ActionError(
          'session-changed',
          `step-and-read response targeted (${wire.instance}, ${wire.run_id}) instead of (${ctx.target.instance}, ${ctx.target.run_id})`,
          'unknown',
        );
      }
      if (stagedOperationSeq !== null) {
        ctx.markStagedOperationConsumed(stagedOperationSeq);
      }

      // Strict 6-key StepWindow projection.
      const time: StepWindow = {
        from_ms: wire.time.from_ms,
        to_ms: wire.time.to_ms,
        delta_ms: wire.time.delta_ms,
        from_ns: wire.time.from_ns,
        to_ns: wire.time.to_ns,
        initial_hold: wire.time.initial_hold,
      };

      const projectedWrites: Record<string, StepWriteOutcome> = {};
      let allWritesApplied = wire.all_writes_applied;
      let anyWriteFailed = false;
      for (const entry of parsedWrites) {
        const peerBucket = Object.hasOwn(wire.writes, entry.peer)
          ? wire.writes[entry.peer]
          : undefined;
        const wireOutcome =
          peerBucket && Object.hasOwn(peerBucket, entry.name) ? peerBucket[entry.name] : undefined;
        if (!wireOutcome) {
          projectedWrites[entry.flatKey] = {
            status: 'unknown',
            peer: entry.peer,
            name: entry.name,
            value: entry.value,
            seq: wire.operation?.seq ?? null,
            code: 'missing-outcome',
            message: 'server omitted write outcome',
          };
          allWritesApplied = false;
          anyWriteFailed = true;
          continue;
        }
        const outcome = projectStepWriteOutcome(wireOutcome, entry.value);
        projectedWrites[entry.flatKey] = outcome;
        if (outcome.status !== 'applied') allWritesApplied = false;
        if (outcome.status === 'not-applied' || outcome.status === 'unknown') anyWriteFailed = true;
      }

      let stagedWrites: Record<string, Record<string, StepWriteOutcome>> | null = null;
      if (wire.staged_writes !== null) {
        stagedWrites = {};
        for (const [peerName, varsMap] of Object.entries(wire.staged_writes)) {
          const peerOut: Record<string, StepWriteOutcome> = {};
          for (const [varName, wireOutcome] of Object.entries(varsMap)) {
            const outcome = projectStepWriteOutcome(wireOutcome);
            peerOut[varName] = outcome;
            if (outcome.status !== 'applied') allWritesApplied = false;
            if (outcome.status === 'not-applied' || outcome.status === 'unknown') {
              anyWriteFailed = true;
            }
          }
          stagedWrites[peerName] = peerOut;
        }
      }

      const projectedReadings: Record<string, SnapshotReading> = {};
      let anyReadingDegraded = false;
      for (const [alias, wireReading] of Object.entries(wire.readings)) {
        const projected = projectSnapshotReadingWire(wireReading);
        projectedReadings[alias] = projected;
        if (projected.status !== 'observed') anyReadingDegraded = true;
      }

      const normalizedOp = wire.operation
        ? normalizeOperationDetail(wire.operation, ctx.target.run_id)
        : null;
      const inlineError =
        wire.error !== null
          ? new ActionError(
              wire.error.code,
              wire.error.message,
              'unknown',
              [],
              undefined,
              normalizedOp,
            )
          : anyWriteFailed
            ? new ActionError(
                'write-failed',
                'one or more writes could not be confirmed after advancing virtual time',
                'unknown',
                [],
                undefined,
                normalizedOp,
              )
            : null;

      const status: 'ok' | 'partial' =
        wire.status === 'partial' || anyWriteFailed || anyReadingDegraded ? 'partial' : 'ok';

      return {
        status,
        all_writes_applied: allWritesApplied,
        target: { instance: ctx.target.instance, run_id: ctx.target.run_id },
        time,
        writes: projectedWrites as ComputedStepWrites<PropOf<O, 'writes'>>,
        readings: projectedReadings as ComputedSnapshotReadings<PropOf<O, 'read'>>,
        staged_writes: stagedWrites,
        error: inlineError,
      };
    })
    .finally(releaseCompound);
}

// --- 3. `run.queryCanWindow(window, filter?, options?)` -----------------------------------------

interface ResolvedCanWindow {
  readonly fromNs: bigint;
  readonly toNs: bigint;
  readonly fromMs: number;
  readonly toMs: number;
  readonly fromInclusive: boolean;
  readonly isDegenerateEmpty: boolean;
  readonly effectiveFromNs: bigint;
}

function parseCanWindowRange(rawWindow: unknown): ResolvedCanWindow | ActionError {
  if (!isPlainObject(rawWindow)) {
    return new ActionError(
      'invalid-argument',
      'window must be a StepWindow or { from_ns, to_ns } / { from_ms, to_ms } range',
      'refused',
    );
  }
  if ('fromMs' in rawWindow || 'toMs' in rawWindow) {
    return new ActionError(
      'invalid-argument',
      'use snake_case { from_ms, to_ms } or { from_ns, to_ns } for queryCanWindow()',
      'refused',
    );
  }
  const hasNs = rawWindow['from_ns'] !== undefined || rawWindow['to_ns'] !== undefined;
  const hasMs = rawWindow['from_ms'] !== undefined || rawWindow['to_ms'] !== undefined;
  const rawFromInclusive = rawWindow['from_inclusive'];
  if (rawFromInclusive !== undefined && typeof rawFromInclusive !== 'boolean') {
    return new ActionError(
      'invalid-argument',
      'window.from_inclusive must be a boolean',
      'refused',
    );
  }

  let fromNs: bigint;
  let toNs: bigint;
  let fromMs: number;
  let toMs: number;
  let fromInclusive: boolean;

  if (hasNs) {
    const fNs = rawWindow['from_ns'];
    const tNs = rawWindow['to_ns'];
    if (typeof fNs !== 'bigint' || typeof tNs !== 'bigint') {
      return new ActionError(
        'invalid-argument',
        'window.from_ns and window.to_ns must both be bigint values',
        'refused',
      );
    }
    if (fNs > tNs) {
      return new ActionError(
        'invalid-argument',
        `window range is inverted: from_ns (${fNs}) > to_ns (${tNs})`,
        'refused',
      );
    }
    const rawInitialHold = rawWindow['initial_hold'];
    if (rawInitialHold !== undefined && typeof rawInitialHold !== 'boolean') {
      return new ActionError(
        'invalid-argument',
        'window.initial_hold must be a boolean',
        'refused',
      );
    }
    const rFromMs = rawWindow['from_ms'];
    const rToMs = rawWindow['to_ms'];
    if (rFromMs !== undefined && (typeof rFromMs !== 'number' || !Number.isFinite(rFromMs))) {
      return new ActionError(
        'invalid-argument',
        'window.from_ms must be a finite number',
        'refused',
      );
    }
    if (rToMs !== undefined && (typeof rToMs !== 'number' || !Number.isFinite(rToMs))) {
      return new ActionError('invalid-argument', 'window.to_ms must be a finite number', 'refused');
    }
    fromNs = fNs;
    toNs = tNs;
    fromMs = rFromMs !== undefined ? rFromMs : Number(fromNs / NS_PER_MS);
    toMs = rToMs !== undefined ? rToMs : Number(toNs / NS_PER_MS);
    fromInclusive = rawFromInclusive !== undefined ? rawFromInclusive : rawInitialHold === true;
  } else if (hasMs) {
    const fMs = rawWindow['from_ms'];
    const tMs = rawWindow['to_ms'];
    if (
      typeof fMs !== 'number' ||
      !Number.isSafeInteger(fMs) ||
      typeof tMs !== 'number' ||
      !Number.isSafeInteger(tMs)
    ) {
      return new ActionError(
        'invalid-argument',
        'window.from_ms and window.to_ms must both be safe integer milliseconds',
        'refused',
      );
    }
    if (fMs > tMs) {
      return new ActionError(
        'invalid-argument',
        `window range is inverted: from_ms (${fMs}) > to_ms (${tMs})`,
        'refused',
      );
    }
    fromMs = fMs;
    toMs = tMs;
    // Exact integer BigInt multiplication (no float rounding via `Math.round(ms * 1e6)`).
    fromNs = BigInt(fMs) * NS_PER_MS;
    toNs = BigInt(tMs) * NS_PER_MS;
    fromInclusive = rawFromInclusive === true;
  } else {
    return new ActionError(
      'invalid-argument',
      'window must specify { from_ns, to_ns } or { from_ms, to_ms }',
      'refused',
    );
  }

  const isDegenerateEmpty = !fromInclusive && fromNs === toNs;
  const effectiveFromNs = isDegenerateEmpty ? fromNs : fromInclusive ? fromNs : fromNs + 1n;
  return {
    fromNs,
    toNs,
    fromMs,
    toMs,
    fromInclusive,
    isDegenerateEmpty,
    effectiveFromNs,
  };
}

function mergeStringList(
  single: string | undefined,
  list: readonly string[] | undefined,
): string[] | undefined {
  if (single === undefined && (!list || list.length === 0)) return undefined;
  const out: string[] = [];
  if (single !== undefined) out.push(single);
  if (list) {
    for (const item of list) {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
}

function mergeNumberList(
  single: number | undefined,
  list: readonly number[] | undefined,
): number[] | undefined {
  if (single === undefined && (!list || list.length === 0)) return undefined;
  const out: number[] = [];
  if (single !== undefined) out.push(single);
  if (list) {
    for (const item of list) {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
}

function validateCanWindowFilter(
  rawFilter: unknown,
): { readonly mode: 'frames' | 'j1939'; readonly filter: CanWindowFilter } | ActionError {
  if (rawFilter === undefined) {
    return { mode: 'frames', filter: {} };
  }
  if (!isPlainObject(rawFilter)) {
    return new ActionError('invalid-argument', 'filter must be an object', 'refused');
  }
  const mode = rawFilter['mode'] ?? 'frames';
  if (mode !== 'frames' && mode !== 'j1939') {
    return new ActionError(
      'invalid-argument',
      'filter.mode must be "frames" or "j1939"',
      'refused',
    );
  }
  const allowed = mode === 'j1939' ? CAN_J1939_FILTER_FIELDS : CAN_FRAMES_FILTER_FIELDS;
  for (const key of Object.keys(rawFilter)) {
    if (!allowed.has(key) && rawFilter[key] !== undefined) {
      return new ActionError(
        'invalid-argument',
        `filter.${key} is not valid for mode "${mode}"`,
        'refused',
      );
    }
  }
  const limit = rawFilter['limit'];
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
  ) {
    return new ActionError(
      'invalid-argument',
      'filter.limit must be a positive safe integer',
      'refused',
    );
  }
  return { mode, filter: rawFilter as CanWindowFilter };
}

function bridgeAbortSignal(signal: AbortSignalLike | undefined): {
  readonly abortSignal: AbortSignal | undefined;
  readonly cleanup: () => void;
} {
  if (!signal) {
    return { abortSignal: undefined, cleanup: () => undefined };
  }
  if (typeof AbortSignal === 'function' && signal instanceof AbortSignal) {
    return { abortSignal: signal, cleanup: () => undefined };
  }
  const ac = new AbortController();
  const onAbort = () => ac.abort(signal.reason);
  if (signal.aborted) {
    ac.abort(signal.reason);
    return { abortSignal: ac.signal, cleanup: () => undefined };
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return {
    abortSignal: ac.signal,
    cleanup: () => {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore cleanup errors.
      }
    },
  };
}

function classifyCanWindowError(
  ctx: RunOpsContext,
  error: unknown,
  callerSignal: AbortSignalLike | undefined,
  handedOff: boolean,
): CanWindowResult<'frames'> | CanWindowResult<'j1939'> {
  if (callerSignal?.aborted) {
    throw abortedActionError(
      callerSignal,
      handedOff ? 'queryCanWindow was aborted' : 'queryCanWindow was aborted before it was sent',
      handedOff ? 'unknown' : 'refused',
    );
  }
  if (isCanSupersededAbort(error)) {
    return {
      status: 'unavailable',
      code: 'superseded',
      message: error instanceof Error && error.message ? error.message : 'CAN query superseded',
    };
  }
  if (error instanceof HttpError) {
    const code = error.problem?.code ?? `http-${error.status}`;
    const reason = error.problem?.reason;
    if (
      error.status === 400 &&
      code === 'unsupported' &&
      (reason === 'no-can-log' || reason === 'inline-timeline')
    ) {
      return { status: 'not-recorded', reason };
    }
    if (error.status === 404 && code === 'not-found' && ctx.getRecordedCan() === false) {
      return { status: 'not-recorded', reason: 'not-recorded' };
    }
    const ae = actionError(error, ctx.target.run_id);
    return { status: 'unavailable', code: ae.code, message: ae.message };
  }
  const ae = actionError(error, ctx.target.run_id);
  return { status: 'unavailable', code: ae.code, message: ae.message };
}

function notRecordedReasonFor(ctx: RunOpsContext): string {
  if (ctx.isCurrentSession()) {
    const reason = ctx.low.session.session.get()?.can?.reason;
    if (typeof reason === 'string' && reason.length > 0) return reason;
  }
  return 'not-recorded';
}

/** Implements `RunHandle.queryCanWindow(window, filter?, options?)`. */
export async function runQueryCanWindow(
  ctx: RunOpsContext,
  rawWindow: CanWindowRange,
  rawFilter?: CanWindowFilter,
  rawOptions?: QueryWindowOptions,
): Promise<CanWindowResult<'frames'> | CanWindowResult<'j1939'>> {
  const opts = validateQueryWindowOptions(rawOptions, 'run.queryCanWindow');
  if (opts instanceof ActionError) throw opts;
  const win = parseCanWindowRange(rawWindow);
  if (win instanceof ActionError) throw win;
  const parsedFilter = validateCanWindowFilter(rawFilter);
  if (parsedFilter instanceof ActionError) throw parsedFilter;

  if (opts.signal?.aborted) {
    throw abortedActionError(
      opts.signal,
      'queryCanWindow was aborted before it was sent',
      'refused',
    );
  }
  if (ctx.isClosed()) {
    return {
      status: 'unavailable',
      code: 'closed',
      message: 'the client was closed before queryCanWindow was sent',
    };
  }

  const { mode, filter } = parsedFilter;
  const limit = win.isDegenerateEmpty ? 1 : (filter.limit ?? CAN_WINDOW_DEFAULT_LIMIT);
  let cleanupBridge: () => void = () => undefined;
  let handedOff = false;

  try {
    const bridged = bridgeAbortSignal(opts.signal);
    cleanupBridge = bridged.cleanup;
    if (opts.signal?.aborted) {
      throw abortedActionError(
        opts.signal,
        'queryCanWindow was aborted before it was sent',
        'refused',
      );
    }
    if (ctx.isClosed()) {
      return {
        status: 'unavailable',
        code: 'closed',
        message: 'the client was closed before queryCanWindow was sent',
      };
    }
    const reqOptions: CanRequestOptions = {
      ...(bridged.abortSignal ? { signal: bridged.abortSignal } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    };
    if (mode === 'j1939') {
      const jf = filter as CanJ1939WindowFilter;
      const networks = mergeStringList(jf.network, jf.networks);
      const pgns = mergeNumberList(jf.pgn, jf.pgns);
      const sas = mergeNumberList(jf.sa, jf.sas);
      const das = mergeNumberList(jf.da, jf.das);
      const params: CanJ1939MessagesQueryParams = {
        from_ns: win.effectiveFromNs,
        to_ns: win.toNs,
        limit,
        ...(networks ? { networks } : {}),
        ...(pgns ? { pgns } : {}),
        ...(jf.pgnPrefix !== undefined ? { pgn_prefix: jf.pgnPrefix } : {}),
        ...(sas ? { sas } : {}),
        ...(das ? { das } : {}),
        ...(jf.daKind !== undefined ? { da_kind: jf.daKind } : {}),
        ...(jf.transports && jf.transports.length > 0 ? { transports: jf.transports } : {}),
        ...(jf.statuses && jf.statuses.length > 0 ? { statuses: jf.statuses } : {}),
      };
      handedOff = true;
      const res = await ctx.low.queryCanJ1939Messages(ctx.target.run_id, params, reqOptions);
      if (opts.signal?.aborted) {
        throw abortedActionError(opts.signal, 'queryCanWindow was aborted', 'unknown');
      }
      if (!res.retention.available) {
        return { status: 'not-recorded', reason: notRecordedReasonFor(ctx) };
      }
      const window_evicted =
        res.requested_evicted ||
        (res.retention.oldest_seq > 1 &&
          res.retention.oldest_at_ns !== null &&
          win.effectiveFromNs <= res.retention.oldest_at_ns);
      const truncated = win.isDegenerateEmpty ? false : res.has_more || res.scan_limited;
      const unclean_close = !res.retention.clean_close;
      // Filter J1939 items by observed completion timestamp `ack_at_ns ?? at_ns` to prevent
      // double-counting multi-frame RTS/CTS messages across consecutive step windows (§5.3).
      const items: readonly CanJ1939MessageItem[] = win.isDegenerateEmpty
        ? []
        : res.items.filter((item) => {
            const observedAtNs = item.ack_at_ns ?? item.at_ns;
            return observedAtNs >= win.effectiveFromNs && observedAtNs <= win.toNs;
          });
      const base = {
        mode: 'j1939' as const,
        from_ns: win.fromNs,
        to_ns: win.toNs,
        from_ms: win.fromMs,
        to_ms: win.toMs,
        from_inclusive: win.fromInclusive,
        count: items.length,
        items,
        window_evicted,
        truncated,
        unclean_close,
        retention: res.retention,
      };
      return window_evicted || truncated || unclean_close
        ? { status: 'incomplete', ...base }
        : { status: 'complete', ...base };
    }

    const ff = filter as CanFramesWindowFilter;
    const networks = mergeStringList(ff.network, ff.networks);
    const canIds = mergeNumberList(ff.canId, ff.canIds);
    const params: CanFramesQueryParams = {
      from_ns: win.effectiveFromNs,
      to_ns: win.toNs,
      limit,
      ...(networks ? { networks } : {}),
      ...(canIds ? { can_ids: canIds } : {}),
      ...(ff.canIdPrefix !== undefined ? { can_id_prefix: ff.canIdPrefix } : {}),
      ...(ff.extended !== undefined ? { extended: ff.extended } : {}),
      ...(ff.rtr !== undefined ? { rtr: ff.rtr } : {}),
      ...(ff.fd !== undefined ? { fd: ff.fd } : {}),
    };
    handedOff = true;
    const res = await ctx.low.queryCanFrames(ctx.target.run_id, params, reqOptions);
    if (opts.signal?.aborted) {
      throw abortedActionError(opts.signal, 'queryCanWindow was aborted', 'unknown');
    }
    if (!res.retention.available) {
      return { status: 'not-recorded', reason: notRecordedReasonFor(ctx) };
    }
    const window_evicted =
      res.requested_evicted ||
      (res.retention.oldest_seq > 1 &&
        res.retention.oldest_at_ns !== null &&
        win.effectiveFromNs <= res.retention.oldest_at_ns);
    const truncated = win.isDegenerateEmpty ? false : res.has_more || res.scan_limited;
    const unclean_close = !res.retention.clean_close;
    const items: readonly CanQueryFrameItem[] = win.isDegenerateEmpty ? [] : res.items;
    const base = {
      mode: 'frames' as const,
      from_ns: win.fromNs,
      to_ns: win.toNs,
      from_ms: win.fromMs,
      to_ms: win.toMs,
      from_inclusive: win.fromInclusive,
      count: items.length,
      items,
      window_evicted,
      truncated,
      unclean_close,
      retention: res.retention,
    };
    return window_evicted || truncated || unclean_close
      ? { status: 'incomplete', ...base }
      : { status: 'complete', ...base };
  } catch (error) {
    return classifyCanWindowError(ctx, error, opts.signal, handedOff);
  } finally {
    cleanupBridge();
  }
}

const PEER_START_OPTION_FIELDS: ReadonlySet<string> = new Set([
  'keepInputs',
  'resetInputs',
  'initialInputs',
  'timeoutMs',
  'signal',
]);

const PEER_STOP_OPTION_FIELDS: ReadonlySet<string> = new Set(['peerTarget', 'timeoutMs', 'signal']);

function validateSingleLineName(value: unknown, label: string): string | ActionError {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\n') ||
    value.includes('\r') ||
    value.includes('\0')
  ) {
    return new ActionError(
      'invalid-argument',
      `${label} must be a non-empty single-line string`,
      'refused',
    );
  }
  return value;
}

function validateUniqueNameList(value: unknown, label: string): readonly string[] | ActionError {
  if (!Array.isArray(value)) {
    return new ActionError(
      'invalid-argument',
      `${label} must be an array of variable names`,
      'refused',
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const valid = validateSingleLineName(item, `${label} entry`);
    if (valid instanceof ActionError) return valid;
    if (seen.has(valid)) {
      return new ActionError('invalid-argument', `${label} names '${valid}' twice`, 'refused');
    }
    seen.add(valid);
    out.push(valid);
  }
  return out;
}

function validatePeerTimeoutMs(raw: unknown, label: string): number | undefined | ActionError {
  if (raw === undefined) return undefined;
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw < 1 ||
    raw > PEER_CONTROL_TIMEOUT_MS_MAX
  ) {
    return new ActionError(
      'invalid-argument',
      `${label} timeoutMs must be an integer between 1 and ${PEER_CONTROL_TIMEOUT_MS_MAX}`,
      'refused',
    );
  }
  return raw;
}

function checkPeerControlPreSend(
  ctx: RunOpsContext,
  opLabel: 'startPeer' | 'stopPeer',
): ActionError | null {
  if (ctx.isClosed()) {
    return new ActionError(
      'closed',
      `the client was closed before ${opLabel} was sent`,
      'refused',
    );
  }
  const snap = ctx.snapshot();
  const link = linkOf(snap);
  if (link === 'rejected' || link === 'incompatible') {
    const why = linkProblem(snap);
    return new ActionError(link, why?.message ?? link, 'refused');
  }
  if (link !== 'online') {
    const why = linkProblem(snap);
    return new ActionError('offline', why?.message ?? 'offline', 'refused');
  }
  return ctx.guardActiveMutation();
}

/**
 * Starts or restarts one registered participant inside a pinned run (`POST api/runs/{run_id}/peers/start`).
 * Never auto-retries or speculatively mutates local peer state.
 */
export async function runStartPeer(
  ctx: RunOpsContext,
  peer: unknown,
  rawOptions?: PeerStartOptions,
): Promise<PeerStartResult> {
  const peerName = validateSingleLineName(peer, 'peer');
  if (peerName instanceof ActionError) throw peerName;

  let opts: Record<string, unknown> = {};
  if (rawOptions !== undefined) {
    if (!isPlainObject(rawOptions)) {
      throw new ActionError('invalid-argument', 'startPeer options must be an object', 'refused');
    }
    if ('target' in rawOptions || 'instance' in rawOptions || 'run_id' in rawOptions) {
      throw new ActionError(
        'invalid-argument',
        'RunHandle.startPeer is already pinned to its run: do not pass target/instance/run_id',
        'refused',
      );
    }
    const unknown = Object.keys(rawOptions).filter((k) => !PEER_START_OPTION_FIELDS.has(k));
    if (unknown.length > 0) {
      throw new ActionError(
        'unknown-field',
        `startPeer options have unknown fields: ${unknown.join(', ')}`,
        'refused',
      );
    }
    opts = rawOptions;
  }

  const signal = opts['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const timeoutMs = validatePeerTimeoutMs(opts['timeoutMs'], 'startPeer');
  if (timeoutMs instanceof ActionError) throw timeoutMs;

  let keepInputs: 'all' | string[] | undefined;
  const rawKeep = opts['keepInputs'];
  if (rawKeep !== undefined) {
    if (rawKeep === 'all') {
      keepInputs = 'all';
    } else {
      const checked = validateUniqueNameList(rawKeep, 'keepInputs');
      if (checked instanceof ActionError) throw checked;
      keepInputs = [...checked];
    }
  }

  let resetInputs: string[] | undefined;
  const rawReset = opts['resetInputs'];
  if (rawReset !== undefined) {
    const checked = validateUniqueNameList(rawReset, 'resetInputs');
    if (checked instanceof ActionError) throw checked;
    resetInputs = [...checked];
  }

  let initialInputs: Record<string, WriteValue> | undefined;
  const rawInitial = opts['initialInputs'];
  if (rawInitial !== undefined) {
    if (!isPlainObject(rawInitial)) {
      throw new ActionError(
        'invalid-argument',
        'initialInputs must be a plain object mapping variable names to values',
        'refused',
      );
    }
    const entries: Record<string, WriteValue> = {};
    for (const [key, val] of Object.entries(rawInitial)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new ActionError('invalid-argument', `invalid initialInputs key '${key}'`, 'refused');
      }
      const validKey = validateSingleLineName(key, 'initialInputs key');
      if (validKey instanceof ActionError) throw validKey;
      if (!isVariableScalar(val)) {
        throw new ActionError(
          'invalid-argument',
          `initialInputs['${key}'] must be a boolean, finite number, or string`,
          'refused',
        );
      }
      Object.defineProperty(entries, key, {
        value: val,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    initialInputs = entries;
  }

  if (resetInputs && resetInputs.length > 0) {
    const resetSet = new Set(resetInputs);
    if (initialInputs) {
      const overlap = Object.keys(initialInputs).filter((k) => resetSet.has(k));
      if (overlap.length > 0) {
        throw new ActionError(
          'invalid-argument',
          `resetInputs and initialInputs cannot both name ${overlap.join(', ')}`,
          'refused',
        );
      }
    }
    if (Array.isArray(keepInputs)) {
      const overlap = keepInputs.filter((k) => resetSet.has(k));
      if (overlap.length > 0) {
        throw new ActionError(
          'invalid-argument',
          `resetInputs and keepInputs cannot both name ${overlap.join(', ')}`,
          'refused',
        );
      }
    }
  }

  if (signal?.aborted) {
    throw abortedActionError(signal, 'startPeer was aborted before sending', 'refused');
  }

  const guardErr = checkPeerControlPreSend(ctx, 'startPeer');
  if (guardErr) throw guardErr;

  const body: PeerStartRequest = {
    instance: ctx.target.instance,
    peer: peerName,
    ...(keepInputs !== undefined ? { keep_inputs: keepInputs } : {}),
    ...(resetInputs !== undefined ? { reset_inputs: resetInputs } : {}),
    ...(initialInputs !== undefined ? { initial_inputs: initialInputs } : {}),
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  };

  return sendPinnedHttp(
    ctx,
    {
      method: 'POST',
      path: buildPeerStartPath(ctx.target.run_id),
      body,
      timeoutMs: (timeoutMs ?? PEER_CONTROL_TIMEOUT_MS_DEFAULT) + STEP_AND_READ_FETCH_GRACE_MS,
    },
    readPeerStartResponse,
    signal,
    `startPeer('${peerName}')`,
    {
      preSendCheck: () => checkPeerControlPreSend(ctx, 'startPeer'),
    },
  );
}

/**
 * Stops one running participant inside a pinned run (`POST api/runs/{run_id}/peers/stop`), pinned to
 * `{ incarnation, connection_id }`. Never rebinds to a newer generation and never auto-retries.
 */
export async function runStopPeer(
  ctx: RunOpsContext,
  peer: unknown,
  rawOptions?: PeerStopOptions,
): Promise<PeerStopResult> {
  const peerName = validateSingleLineName(peer, 'peer');
  if (peerName instanceof ActionError) throw peerName;

  let opts: Record<string, unknown> = {};
  if (rawOptions !== undefined) {
    if (!isPlainObject(rawOptions)) {
      throw new ActionError('invalid-argument', 'stopPeer options must be an object', 'refused');
    }
    if ('target' in rawOptions || 'instance' in rawOptions || 'run_id' in rawOptions) {
      throw new ActionError(
        'invalid-argument',
        'RunHandle.stopPeer is already pinned to its run: pass peerTarget for peer identity, not target/instance/run_id',
        'refused',
      );
    }
    const unknown = Object.keys(rawOptions).filter((k) => !PEER_STOP_OPTION_FIELDS.has(k));
    if (unknown.length > 0) {
      throw new ActionError(
        'unknown-field',
        `stopPeer options have unknown fields: ${unknown.join(', ')}`,
        'refused',
      );
    }
    opts = rawOptions;
  }

  const signal = opts['signal'];
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new ActionError('invalid-argument', 'options.signal must be an AbortSignal', 'refused');
  }
  const timeoutMs = validatePeerTimeoutMs(opts['timeoutMs'], 'stopPeer');
  if (timeoutMs instanceof ActionError) throw timeoutMs;

  let pinnedPeerTarget: WriteTargetRef | null;
  if (opts['peerTarget'] !== undefined) {
    if (!isValidWriteTargetRef(opts['peerTarget'])) {
      throw new ActionError(
        'invalid-argument',
        'options.peerTarget must have non-empty incarnation and positive integer connection_id',
        'refused',
      );
    }
    pinnedPeerTarget = copyWriteTargetRef(opts['peerTarget']);
  } else {
    pinnedPeerTarget = capturePeerTarget(ctx.low.variables.state.get().peers, peerName);
  }

  if (signal?.aborted) {
    throw abortedActionError(signal, 'stopPeer was aborted before sending', 'refused');
  }

  const guardErr = checkPeerControlPreSend(ctx, 'stopPeer');
  if (guardErr) throw guardErr;

  if (pinnedPeerTarget === null) {
    throw new ActionError(
      'missing-target',
      `peer '${peerName}' has no active incarnation and connection_id to stop`,
      'refused',
    );
  }

  const body: PeerStopRequest = {
    instance: ctx.target.instance,
    target: {
      peer: peerName,
      incarnation: pinnedPeerTarget.incarnation,
      connection_id: pinnedPeerTarget.connection_id,
    },
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  };

  return sendPinnedHttp(
    ctx,
    {
      method: 'POST',
      path: buildPeerStopPath(ctx.target.run_id),
      body,
      timeoutMs: (timeoutMs ?? PEER_CONTROL_TIMEOUT_MS_DEFAULT) + STEP_AND_READ_FETCH_GRACE_MS,
    },
    readPeerStopResponse,
    signal,
    `stopPeer('${peerName}')`,
    {
      preSendCheck: () => checkPeerControlPreSend(ctx, 'stopPeer'),
    },
  );
}
