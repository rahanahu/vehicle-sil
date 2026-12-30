/**
 * Shapes and strict wire parsers for the GUI server's standalone Direct Vector XL diagnostics API
 * (`GET api/direct/candidates`, `POST api/direct/prepare`, `POST api/direct/start`,
 * `GET api/direct`, and `POST api/direct/stop-all`).
 *
 * Server-scoped (`DirectXlOwner` + `DirectCatalog`), independent of SIL Runs.
 */

import type { AbortSignalLike } from '../abort-signal';
import { Open, ProtocolError, array, boolean, field, nullable, object, string } from './read';
import { nonEmptyString, safeInteger } from './server-common';

/** Optional cancellation and timeout overrides for `/api/direct*` requests. */
export interface DirectRequestOptions {
  readonly signal?: AbortSignalLike | undefined;
  readonly timeoutMs?: number | undefined;
}

/** One administrator-approved direct Vector XL diagnostic candidate (`GET api/direct/candidates`). */
export interface DirectCandidate {
  id: string;
  label: string;
  version: string;
}

/** Response of `GET api/direct/candidates`. */
export interface DirectList {
  instance: string;
  candidates: DirectCandidate[];
}

/** Opaque selection payload accepted by `POST api/direct/prepare` and `POST api/direct/start`. */
export interface DirectSelection {
  instance: string;
  id: string;
  version: string;
}

/** One enumerated Vector XL channel returned by `POST api/direct/prepare`. */
export interface DirectChannel {
  id: string;
  label: string;
  hw_type: number;
  hw_index: number;
  serial: number;
  hw_channel: number;
  busy: boolean;
  shared: boolean;
}

/** Response of `POST api/direct/prepare` (one-shot channel selection version). */
export interface DirectPreparation {
  version: string;
  peer: string;
  channels: DirectChannel[];
}

/** Response of `POST api/direct/start` after readiness confirmation. */
export interface DirectStarted {
  instance: string;
  target: string;
}

/** Authoritative lifecycle state reported by `DirectXlOwner` on `GET api/direct`. */
export type DirectTargetState = Open<
  'starting' | 'running' | 'stopping' | 'unreleased' | 'ended' | 'failed'
>;

/** One outstanding direct diagnostic target returned by `GET api/direct`. */
export interface DirectTarget {
  target: string;
  peer: string;
  channel: string;
  state: DirectTargetState;
  result: string | null;
  shared_bus: boolean;
}

/** Response of `GET api/direct`. */
export interface DirectStatus {
  instance: string;
  targets: DirectTarget[];
}

/** Request body of `POST api/direct/stop-all` (must list every displayed target ID once). */
export interface DirectStopRequest {
  instance: string;
  targets: string[];
}

/** Whether the stop request reached one direct diagnostic child. */
export type DirectStopRequestStatus = 'sent' | 'not-sent' | 'already-ending' | 'failed' | 'unknown';

/** Whether the direct diagnostic child process and Vector XL channel have been released. */
export type DirectStopReleaseStatus = 'released' | 'remaining' | 'unknown';

/** Per-target stop outcome returned by `POST api/direct/stop-all`. */
export interface DirectStopResult {
  target: string;
  request: DirectStopRequestStatus;
  release: DirectStopReleaseStatus;
  reason: string | null;
}

/** Response of `POST api/direct/stop-all`. */
export interface DirectStopResponse {
  instance: string;
  results: DirectStopResult[];
}

const STOP_REQUEST_STATUSES: ReadonlySet<string> = new Set([
  'sent',
  'not-sent',
  'already-ending',
  'failed',
  'unknown',
]);

const STOP_RELEASE_STATUSES: ReadonlySet<string> = new Set(['released', 'remaining', 'unknown']);

function readStopRequestStatus(value: unknown, path: string): DirectStopRequestStatus {
  const s = string(value, path);
  if (!STOP_REQUEST_STATUSES.has(s)) {
    throw new ProtocolError(path, `expected direct stop request status, got ${JSON.stringify(s)}`);
  }
  return s as DirectStopRequestStatus;
}

function readStopReleaseStatus(value: unknown, path: string): DirectStopReleaseStatus {
  const s = string(value, path);
  if (!STOP_RELEASE_STATUSES.has(s)) {
    throw new ProtocolError(path, `expected direct stop release status, got ${JSON.stringify(s)}`);
  }
  return s as DirectStopReleaseStatus;
}

function readDirectCandidate(value: unknown, path: string): DirectCandidate {
  const f = object(value, path);
  return {
    id: field(f, path, 'id', nonEmptyString),
    label: field(f, path, 'label', nonEmptyString),
    version: field(f, path, 'version', nonEmptyString),
  };
}

function readDirectChannel(value: unknown, path: string): DirectChannel {
  const f = object(value, path);
  return {
    id: field(f, path, 'id', nonEmptyString),
    label: field(f, path, 'label', nonEmptyString),
    hw_type: field(f, path, 'hw_type', safeInteger),
    hw_index: field(f, path, 'hw_index', safeInteger),
    serial: field(f, path, 'serial', safeInteger),
    hw_channel: field(f, path, 'hw_channel', safeInteger),
    busy: field(f, path, 'busy', boolean),
    shared: field(f, path, 'shared', boolean),
  };
}

function readDirectTarget(value: unknown, path: string): DirectTarget {
  const f = object(value, path);
  return {
    target: field(f, path, 'target', nonEmptyString),
    peer: field(f, path, 'peer', nonEmptyString),
    channel: field(f, path, 'channel', nonEmptyString),
    state: field(f, path, 'state', nonEmptyString) as DirectTargetState,
    result: field(f, path, 'result', nullable(string)),
    shared_bus: field(f, path, 'shared_bus', boolean),
  };
}

function readDirectStopResult(value: unknown, path: string): DirectStopResult {
  const f = object(value, path);
  return {
    target: field(f, path, 'target', nonEmptyString),
    request: field(f, path, 'request', readStopRequestStatus),
    release: field(f, path, 'release', readStopReleaseStatus),
    reason: field(f, path, 'reason', nullable(string)),
  };
}

/** Reads `GET api/direct/candidates`. */
export const readDirectList = (value: unknown): DirectList => {
  const path = 'response';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    candidates: field(f, path, 'candidates', array(readDirectCandidate)),
  };
};

/** Reads `POST api/direct/prepare`. */
export const readDirectPreparation = (value: unknown): DirectPreparation => {
  const path = 'response';
  const f = object(value, path);
  return {
    version: field(f, path, 'version', nonEmptyString),
    peer: field(f, path, 'peer', nonEmptyString),
    channels: field(f, path, 'channels', array(readDirectChannel)),
  };
};

/** Reads `POST api/direct/start`. */
export const readDirectStarted = (value: unknown): DirectStarted => {
  const path = 'response';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    target: field(f, path, 'target', nonEmptyString),
  };
};

/** Reads `GET api/direct`. */
export const readDirectStatus = (value: unknown): DirectStatus => {
  const path = 'response';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    targets: field(f, path, 'targets', array(readDirectTarget)),
  };
};

/** Reads `POST api/direct/stop-all`. */
export const readDirectStopResponse = (value: unknown): DirectStopResponse => {
  const path = 'response';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    results: field(f, path, 'results', array(readDirectStopResult)),
  };
};
