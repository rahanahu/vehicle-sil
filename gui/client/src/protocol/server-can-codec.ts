/**
 * Shapes and strict wire parsers for the GUI server's runtime CAN/J1939 signal codec HTTP API
 * (`/api/can-codecs`, `/api/can-codecs/register`, `/api/can-codecs/unregister`, `/api/can-codecs/decode`, `/api/can-codecs/decode-batch`),
 * plus typed error-detail helpers for `409 codec-conflict`, `422 invalid-codec`, and `503 codec-unavailable`.
 */

import {
  ProtocolError,
  Reader,
  array,
  boolean,
  field,
  nullable,
  number,
  object,
  optional,
  record,
  string,
} from './read';
import { nonEmptyString, nonNegativeInteger, safeInteger } from './server-common';
import {
  CanJ1939MessageStatus,
  CanJ1939Transport,
  CanRowDecodeSummary,
  readCanRowDecodeSummary,
  readJ1939Status,
} from './server-http';

/** Source definition format accepted by `POST api/can-codecs/register`. */
export type CanCodecFormat = 'yaml' | 'dbc' | 'json';

/** DBC interpretation mode accepted when registering a `.dbc` definition. */
export type CanCodecDbcMode = 'auto' | 'raw' | 'j1939';

/** How a registered codec definition was supplied to the GUI server. */
export type CanCodecSourceKind = 'file' | 'text';

/** Whether a registered codec was auto-synced from `simulation.yaml` or registered manually. */
export type CanCodecOrigin = 'config' | 'user';

/** Byte order of a decoded CAN/J1939 signal. */
export type CanCodecByteOrder = 'little' | 'big';

/** Match kind of a decoded row or definition. */
export type CanCodecMatchKind = 'raw' | 'j1939';

/** Result status returned by `POST api/can-codecs/decode`. */
export type CanCodecDecodeStatus =
  'decoded' | 'unmatched' | 'transfer_incomplete' | 'payload_too_short' | 'rtr_frame';

/** Per-signal decode state returned in `CanCodecDecodedSignal.state`. */
export type CanCodecSignalState =
  'valid' | 'out_of_range' | 'error' | 'not_available' | 'special' | 'undefined';

/** Well-known error codes returned by `/api/can-codecs*` endpoints. */
export type CanCodecErrorCode = 'codec-conflict' | 'invalid-codec' | 'codec-unavailable';

/** Metadata for one registered CAN/J1939 codec source. */
export interface CanCodecInfo {
  id: string;
  network: string;
  filename: string;
  format: CanCodecFormat;
  source_kind: CanCodecSourceKind;
  origin?: CanCodecOrigin;
  file: string | null;
  message_count: number;
  raw_count: number;
  j1939_count: number;
}

/** Non-blocking warning produced while auto-syncing `networks[].codecs` from `check --json`. */
export interface CanCodecSyncWarning {
  network: string;
  file: string;
  code: string;
  message: string;
}

/** Answer of `GET api/can-codecs` (optionally filtered by `network`). */
export interface CanCodecsListResponse {
  instance: string;
  available: boolean;
  reason: string | null;
  codec_revision?: number;
  networks: Record<string, CanCodecInfo[]>;
  items: CanCodecInfo[];
  sync_warnings?: CanCodecSyncWarning[];
}

/** Body of `POST api/can-codecs/register` when registering a workspace-relative file under `--root`. */
export interface CanCodecRegisterFileRequest {
  network: string;
  file: string;
  format?: CanCodecFormat;
  mode?: CanCodecDbcMode;
}

/** Body of `POST api/can-codecs/register` when uploading definition text directly. */
export interface CanCodecRegisterTextRequest {
  network: string;
  filename: string;
  text: string;
  format?: CanCodecFormat;
  mode?: CanCodecDbcMode;
}

/** Body of `POST api/can-codecs/register` (either workspace `file` or uploaded `filename` + `text`). */
export type CanCodecRegisterRequest = CanCodecRegisterFileRequest | CanCodecRegisterTextRequest;

/** Answer of `POST api/can-codecs/register`. */
export interface CanCodecRegisterResponse {
  instance: string;
  codec_revision?: number;
  codec: CanCodecInfo;
  warnings: string[];
}

/** Body of `POST api/can-codecs/unregister` (specify exactly one of `id`, `network`, or `all: true`). */
export type CanCodecUnregisterRequest =
  | { id: string; network?: never; all?: never }
  | { network: string; id?: never; all?: never }
  | { all: true; id?: never; network?: never };

/** Answer of `POST api/can-codecs/unregister`. */
export interface CanCodecUnregisterResponse {
  instance: string;
  codec_revision?: number;
  removed_ids: string[];
}

/** Body of `POST api/can-codecs/decode` for a Raw CAN frame row. */
export interface CanCodecDecodeRawRequest {
  kind: 'raw';
  network: string;
  can_id: number;
  extended: boolean;
  rtr?: boolean;
  data?: string;
}

/** Body of `POST api/can-codecs/decode` for a reconstructed J1939 message row. */
export interface CanCodecDecodeJ1939Request {
  kind: 'j1939';
  network: string;
  pgn: number | null;
  sa: number;
  da?: number | null;
  transport?: CanJ1939Transport;
  status?: CanJ1939MessageStatus;
  expected_length?: number | null;
  data?: string;
}

/** Body of `POST api/can-codecs/decode` (discriminated on `kind`). */
export type CanCodecDecodeRequest = CanCodecDecodeRawRequest | CanCodecDecodeJ1939Request;

/** Maximum number of items accepted in a single `POST api/can-codecs/decode-batch` request. */
export const MAX_CAN_CODEC_DECODE_BATCH_ITEMS = 2000;

/** Body of `POST api/can-codecs/decode-batch`. */
export interface CanCodecDecodeBatchRequest {
  items: readonly CanCodecDecodeRequest[];
  max_signals?: number;
}

/** Matched message definition metadata returned in `CanCodecDecodeResponse.definition`. */
export interface CanCodecDecodedDefinition {
  name: string;
  comment: string;
  match_kind: CanCodecMatchKind;
  pgn: number | null;
  pgn_hex: string | null;
  can_id: number | null;
  can_id_hex: string | null;
  extended: boolean | null;
  sa: number | null;
  da: number | null;
  length: number;
}

/**
 * One decoded signal in `CanCodecDecodeResponse.signals`.
 *
 * 64-bit integer fields (`raw`, `raw_min`, `raw_max`) are always exact decimal strings on the wire
 * and are never parsed into JS `number` so values beyond 2^53 - 1 keep full precision.
 */
export interface CanCodecDecodedSignal {
  name: string;
  state: CanCodecSignalState;
  raw: string;
  raw_hex: string;
  physical: number | null;
  unit: string;
  enum_name: string | null;
  special_name: string | null;
  spn: number | null;
  start_bit: number;
  length: number;
  byte_order: CanCodecByteOrder;
  signed: boolean;
  scale: number;
  offset: number;
  raw_min: string;
  raw_max: string;
  comment: string;
}

/** Answer of `POST api/can-codecs/decode`. */
export interface CanCodecDecodeResponse {
  kind: CanCodecMatchKind;
  network: string;
  matched: boolean;
  status: CanCodecDecodeStatus;
  transfer_status: CanJ1939MessageStatus | null;
  source_id: string | null;
  filename: string | null;
  definition: CanCodecDecodedDefinition | null;
  payload_length: number;
  expected_length: number | null;
  reason: string | null;
  signals: CanCodecDecodedSignal[];
  codec_revision?: number;
}

/** Answer of `POST api/can-codecs/decode-batch`. */
export interface CanCodecDecodeBatchResponse {
  codec_revision: number;
  items: (CanRowDecodeSummary | null)[];
}

/** One overlapping definition entry in `409 codec-conflict` (`detail.conflicts[]`). */
export interface CanCodecConflictItem {
  network: string;
  existing_id: string;
  existing_file: string;
  existing_definition: string;
  incoming_file: string;
  incoming_definition: string;
  reason: string;
}

/** Structured `detail` of `409 codec-conflict`. */
export interface CanCodecConflictDetail {
  conflicts: CanCodecConflictItem[];
}

/** Structured `detail` of `422 invalid-codec` (including DBC `multiplexing-unsupported` errors). */
export interface CanCodecInvalidDetail {
  reason: string;
  filename: string | null;
  message_name: string | null;
  signal_name: string | null;
  line: number | null;
}

// --- Path builder --------------------------------------------------------------------------------

/** Builds the relative path (+ optional `network` query string) for `GET api/can-codecs`. */
export function buildCanCodecsListPath(network?: string): string {
  if (network !== undefined && network.length > 0) {
    return `api/can-codecs?network=${encodeURIComponent(network)}`;
  }
  return 'api/can-codecs';
}

// --- Strict wire readers -------------------------------------------------------------------------

const VALID_CODEC_FORMATS = new Set<string>(['yaml', 'dbc', 'json']);
const VALID_CODEC_SOURCE_KINDS = new Set<string>(['file', 'text']);
const VALID_CODEC_DECODE_STATUSES = new Set<string>([
  'decoded',
  'unmatched',
  'transfer_incomplete',
  'payload_too_short',
  'rtr_frame',
]);
const VALID_CODEC_SIGNAL_STATES = new Set<string>([
  'valid',
  'out_of_range',
  'error',
  'not_available',
  'special',
  'undefined',
]);

function boundedInteger(min: number, max: number): Reader<number> {
  return (value, path) => {
    const n = safeInteger(value, path);
    if (n < min || n > max) {
      throw new ProtocolError(path, `an integer in [${min}, ${max}]`);
    }
    return n;
  };
}

const readCanCodecFormat: Reader<CanCodecFormat> = (value, path) => {
  if (typeof value === 'string' && VALID_CODEC_FORMATS.has(value)) {
    return value as CanCodecFormat;
  }
  throw new ProtocolError(path, '"yaml", "dbc", or "json"');
};

const readCanCodecSourceKind: Reader<CanCodecSourceKind> = (value, path) => {
  if (typeof value === 'string' && VALID_CODEC_SOURCE_KINDS.has(value)) {
    return value as CanCodecSourceKind;
  }
  throw new ProtocolError(path, '"file" or "text"');
};

const readCanCodecOrigin: Reader<CanCodecOrigin> = (value, path) => {
  if (value === 'config' || value === 'user') return value;
  throw new ProtocolError(path, '"config" or "user"');
};

export const readCanCodecSyncWarning = (
  value: unknown,
  path = 'can_codec_sync_warning',
): CanCodecSyncWarning => {
  const f = object(value, path);
  return {
    network: field(f, path, 'network', nonEmptyString),
    file: field(f, path, 'file', nonEmptyString),
    code: field(f, path, 'code', nonEmptyString),
    message: field(f, path, 'message', string),
  };
};

const readCanCodecMatchKind: Reader<CanCodecMatchKind> = (value, path) => {
  if (value === 'raw' || value === 'j1939') return value;
  throw new ProtocolError(path, '"raw" or "j1939"');
};

const readCanCodecByteOrder: Reader<CanCodecByteOrder> = (value, path) => {
  if (value === 'little' || value === 'big') return value;
  throw new ProtocolError(path, '"little" or "big"');
};

const readCanCodecDecodeStatus: Reader<CanCodecDecodeStatus> = (value, path) => {
  if (typeof value === 'string' && VALID_CODEC_DECODE_STATUSES.has(value)) {
    return value as CanCodecDecodeStatus;
  }
  throw new ProtocolError(path, 'a valid CAN codec decode status');
};

const readCanCodecSignalState: Reader<CanCodecSignalState> = (value, path) => {
  if (typeof value === 'string' && VALID_CODEC_SIGNAL_STATES.has(value)) {
    return value as CanCodecSignalState;
  }
  throw new ProtocolError(path, 'a valid CAN codec signal state');
};

const readCanCodecInfo: Reader<CanCodecInfo> = (value, path) => {
  const f = object(value, path);
  return {
    id: field(f, path, 'id', nonEmptyString),
    network: field(f, path, 'network', nonEmptyString),
    filename: field(f, path, 'filename', nonEmptyString),
    format: field(f, path, 'format', readCanCodecFormat),
    source_kind: field(f, path, 'source_kind', readCanCodecSourceKind),
    ...(f['origin'] !== undefined ? { origin: field(f, path, 'origin', readCanCodecOrigin) } : {}),
    file: field(f, path, 'file', nullable(string)),
    message_count: field(f, path, 'message_count', nonNegativeInteger),
    raw_count: field(f, path, 'raw_count', nonNegativeInteger),
    j1939_count: field(f, path, 'j1939_count', nonNegativeInteger),
  };
};

/** Reads the answer of `GET api/can-codecs`. */
export const readCanCodecsListResponse = (value: unknown): CanCodecsListResponse => {
  const path = 'can_codecs';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    available: field(f, path, 'available', boolean),
    reason: field(f, path, 'reason', nullable(string)),
    ...(f['codec_revision'] !== undefined
      ? { codec_revision: field(f, path, 'codec_revision', nonNegativeInteger) }
      : {}),
    networks: field(f, path, 'networks', record(array(readCanCodecInfo))),
    items: field(f, path, 'items', array(readCanCodecInfo)),
    ...(f['sync_warnings'] !== undefined
      ? { sync_warnings: field(f, path, 'sync_warnings', array(readCanCodecSyncWarning)) }
      : {}),
  };
};

/** Reads the answer of `POST api/can-codecs/register`. */
export const readCanCodecRegisterResponse = (value: unknown): CanCodecRegisterResponse => {
  const path = 'can_codec_register';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    ...(f['codec_revision'] !== undefined
      ? { codec_revision: field(f, path, 'codec_revision', nonNegativeInteger) }
      : {}),
    codec: field(f, path, 'codec', readCanCodecInfo),
    warnings: field(f, path, 'warnings', array(string)),
  };
};

/** Reads the answer of `POST api/can-codecs/unregister`. */
export const readCanCodecUnregisterResponse = (value: unknown): CanCodecUnregisterResponse => {
  const path = 'can_codec_unregister';
  const f = object(value, path);
  return {
    instance: field(f, path, 'instance', nonEmptyString),
    ...(f['codec_revision'] !== undefined
      ? { codec_revision: field(f, path, 'codec_revision', nonNegativeInteger) }
      : {}),
    removed_ids: field(f, path, 'removed_ids', array(nonEmptyString)),
  };
};

const readCanCodecDecodedDefinition: Reader<CanCodecDecodedDefinition> = (value, path) => {
  const f = object(value, path);
  return {
    name: field(f, path, 'name', nonEmptyString),
    comment: field(f, path, 'comment', string),
    match_kind: field(f, path, 'match_kind', readCanCodecMatchKind),
    pgn: field(f, path, 'pgn', nullable(boundedInteger(0, 0x3ffff))),
    pgn_hex: field(f, path, 'pgn_hex', nullable(nonEmptyString)),
    can_id: field(f, path, 'can_id', nullable(boundedInteger(0, 0x1fffffff))),
    can_id_hex: field(f, path, 'can_id_hex', nullable(nonEmptyString)),
    extended: field(f, path, 'extended', nullable(boolean)),
    sa: field(f, path, 'sa', nullable(boundedInteger(0, 0xff))),
    da: field(f, path, 'da', nullable(boundedInteger(0, 0xff))),
    length: field(f, path, 'length', nonNegativeInteger),
  };
};

const readCanCodecDecodedSignal: Reader<CanCodecDecodedSignal> = (value, path) => {
  const f = object(value, path);
  return {
    name: field(f, path, 'name', nonEmptyString),
    state: field(f, path, 'state', readCanCodecSignalState),
    raw: field(f, path, 'raw', nonEmptyString),
    raw_hex: field(f, path, 'raw_hex', nonEmptyString),
    physical: field(f, path, 'physical', nullable(number)),
    unit: field(f, path, 'unit', string),
    enum_name: field(f, path, 'enum_name', nullable(string)),
    special_name: field(f, path, 'special_name', nullable(string)),
    spn: field(f, path, 'spn', nullable(nonNegativeInteger)),
    start_bit: field(f, path, 'start_bit', nonNegativeInteger),
    length: field(f, path, 'length', boundedInteger(1, 64)),
    byte_order: field(f, path, 'byte_order', readCanCodecByteOrder),
    signed: field(f, path, 'signed', boolean),
    scale: field(f, path, 'scale', number),
    offset: field(f, path, 'offset', number),
    raw_min: field(f, path, 'raw_min', nonEmptyString),
    raw_max: field(f, path, 'raw_max', nonEmptyString),
    comment: field(f, path, 'comment', string),
  };
};

const readCanCodecDecodeItem: Reader<CanCodecDecodeResponse> = (value, path) => {
  const f = object(value, path);
  return {
    kind: field(f, path, 'kind', readCanCodecMatchKind),
    network: field(f, path, 'network', nonEmptyString),
    matched: field(f, path, 'matched', boolean),
    status: field(f, path, 'status', readCanCodecDecodeStatus),
    transfer_status: field(f, path, 'transfer_status', nullable(readJ1939Status)),
    source_id: field(f, path, 'source_id', nullable(nonEmptyString)),
    filename: field(f, path, 'filename', nullable(nonEmptyString)),
    definition: field(f, path, 'definition', nullable(readCanCodecDecodedDefinition)),
    payload_length: field(f, path, 'payload_length', nonNegativeInteger),
    expected_length: field(f, path, 'expected_length', nullable(nonNegativeInteger)),
    reason: field(f, path, 'reason', nullable(string)),
    signals: field(f, path, 'signals', array(readCanCodecDecodedSignal)),
    ...(f['codec_revision'] !== undefined
      ? { codec_revision: field(f, path, 'codec_revision', nonNegativeInteger) }
      : {}),
  };
};

/** Reads the answer of `POST api/can-codecs/decode`. */
export const readCanCodecDecodeResponse = (value: unknown): CanCodecDecodeResponse =>
  readCanCodecDecodeItem(value, 'can_codec_decode');

/** Reads the answer of `POST api/can-codecs/decode-batch`. */
export const readCanCodecDecodeBatchResponse = (value: unknown): CanCodecDecodeBatchResponse => {
  const path = 'can_codec_decode_batch';
  const f = object(value, path);
  return {
    codec_revision: field(f, path, 'codec_revision', nonNegativeInteger),
    items: field(f, path, 'items', array(nullable(readCanRowDecodeSummary))),
  };
};

// --- Structured error-detail readers & extractors ------------------------------------------------

const readCanCodecConflictItem: Reader<CanCodecConflictItem> = (value, path) => {
  const f = object(value, path);
  return {
    network: field(f, path, 'network', string),
    existing_id: field(f, path, 'existing_id', optional(string, '')),
    existing_file: field(f, path, 'existing_file', string),
    existing_definition: field(f, path, 'existing_definition', string),
    incoming_file: field(f, path, 'incoming_file', string),
    incoming_definition: field(f, path, 'incoming_definition', string),
    reason: field(f, path, 'reason', string),
  };
};

/** Strictly reads the structured `detail` payload of `409 codec-conflict`. */
export const readCanCodecConflictDetail = (
  value: unknown,
  path = 'error.detail',
): CanCodecConflictDetail => {
  const f = object(value, path);
  return {
    conflicts: field(f, path, 'conflicts', array(readCanCodecConflictItem)),
  };
};

/** Strictly reads the structured `detail` payload of `422 invalid-codec`. */
export const readCanCodecInvalidDetail = (
  value: unknown,
  path = 'error.detail',
): CanCodecInvalidDetail => {
  const f = object(value, path);
  return {
    reason: field(f, path, 'reason', nonEmptyString),
    filename: field(f, path, 'filename', optional(nullable(string), null)),
    message_name: field(f, path, 'message_name', optional(nullable(string), null)),
    signal_name: field(f, path, 'signal_name', optional(nullable(string), null)),
    line: field(f, path, 'line', optional(nullable(nonNegativeInteger), null)),
  };
};

interface ResolvedErrorEnvelope {
  code: string | null;
  detail: unknown;
  reason?: string;
}

function unwrapErrorEnvelope(error: unknown): ResolvedErrorEnvelope | null {
  if (typeof error !== 'object' || error === null || Array.isArray(error)) return null;
  const obj = error as Record<string, unknown>;

  // HttpError shape: { status, problem: { code, message, detail?, reason? } | null }
  if ('problem' in obj) {
    const prob = obj['problem'];
    if (typeof prob !== 'object' || prob === null || Array.isArray(prob)) return null;
    const p = prob as Record<string, unknown>;
    return {
      code: typeof p['code'] === 'string' ? p['code'] : null,
      detail: p['detail'],
      reason: typeof p['reason'] === 'string' ? p['reason'] : undefined,
    };
  }

  // Raw wire envelope shape: { error: { code, message, detail? } }
  if ('error' in obj && !('code' in obj)) {
    const inner = obj['error'];
    if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) return null;
    const e = inner as Record<string, unknown>;
    return {
      code: typeof e['code'] === 'string' ? e['code'] : null,
      detail: e['detail'],
      reason: typeof e['reason'] === 'string' ? e['reason'] : undefined,
    };
  }

  // ActionError / ServerProblem / Refused shape: { code, message?, detail?, reason? }
  if (typeof obj['code'] === 'string') {
    return {
      code: obj['code'],
      detail: obj['detail'],
      reason: typeof obj['reason'] === 'string' ? obj['reason'] : undefined,
    };
  }

  // Bare detail object directly
  return { code: null, detail: obj };
}

/**
 * Extracts typed `409 codec-conflict` details (`conflicts[]`) from an `HttpError`, `ActionError`,
 * `ServerProblem`, wire error envelope, or bare detail object. Returns `null` if `error` is not a
 * `codec-conflict` or does not carry a valid conflicts payload.
 */
export function extractCanCodecConflictDetail(error: unknown): CanCodecConflictDetail | null {
  const env = unwrapErrorEnvelope(error);
  if (!env) return null;
  if (env.code !== null && env.code !== 'codec-conflict') return null;
  if (env.detail === undefined || env.detail === null) return null;
  try {
    return readCanCodecConflictDetail(env.detail);
  } catch {
    return null;
  }
}

/**
 * Extracts typed `422 invalid-codec` details (including DBC `multiplexing-unsupported` fields
 * `reason`, `filename`, `message_name`, `signal_name`, `line`) from an `HttpError`, `ActionError`,
 * `ServerProblem`, wire error envelope, or bare detail object. Returns `null` if `error` is not an
 * `invalid-codec` error or lacks valid detail.
 */
export function extractCanCodecInvalidDetail(error: unknown): CanCodecInvalidDetail | null {
  const env = unwrapErrorEnvelope(error);
  if (!env) return null;
  if (env.code !== null && env.code !== 'invalid-codec') return null;
  if (env.detail !== undefined && env.detail !== null) {
    try {
      return readCanCodecInvalidDetail(env.detail);
    } catch {
      return null;
    }
  }
  if (env.code === 'invalid-codec' && env.reason) {
    return {
      reason: env.reason,
      filename: null,
      message_name: null,
      signal_name: null,
      line: null,
    };
  }
  return null;
}

/**
 * Returns `true` when `error` represents a `503 codec-unavailable` error (from `HttpError`,
 * `ActionError`, `ServerProblem`, or a wire error envelope).
 */
export function isCanCodecUnavailableError(error: unknown): boolean {
  const env = unwrapErrorEnvelope(error);
  return env !== null && env.code === 'codec-unavailable';
}
