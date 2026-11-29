/**
 * WebSocket message shapes and readers, plus variable/operation wire summaries carried over WebSocket and summaries.
 */

import {
  Open,
  ProtocolError,
  Reader,
  Unreadable,
  array,
  boolean,
  field,
  integer,
  items,
  lenient,
  nullable,
  number,
  object,
  optional,
  record,
  soft,
  string,
  version,
} from './read';
import { LauncherEvent, readLauncherEvent } from './launcher';
import {
  PROTOCOL_VERSION,
  RuntimeStatus,
  ServerAllowed,
  ServerProblem,
  nonEmptyString,
  nonNegativeInteger,
  partlyRecord,
  readRuntimeStatus,
  readServerAllowed,
  readServerProblem,
  safeInteger,
} from './server-common';
import { SessionSummary, readSessionSummary } from './server-session';

/**
 * Whether the ECU uses a variable now (information only; it never changes how the variable is read or written).
 * unknown: the ECU has not said yet; active: in use (also every variable that does not report it); inactive: not used
 * by the ECU now.
 */
export type VariableAvailability = 'unknown' | 'active' | 'inactive';

/** Reads an availability. A value this library does not know, or none (an older server), is `active`. */
export const readAvailability = (value: unknown): VariableAvailability =>
  value === 'unknown' || value === 'inactive' ? value : 'active';

/** Definition of one variable (`variables.peers[].variables[]` of the summary). */
export interface VariableSummary {
  name: string;
  type: Open<'bool' | 'integer' | 'real' | 'enum'>;
  role: Open<'input' | 'output' | 'parameter'>;
  writable: boolean;
  /** Whether vehicle-sil added the variable (`ecu.connected`, `peer.*`, `j1939.*`, `can.*`, `lin.*`, `eth.*`) rather than the ECU application declaring it. */
  builtin: boolean;
  unit: string;
  min: number | null;
  max: number | null;
  step: number | null;
  description: string;
  /** Items of an enum (when type is enum; null otherwise). */
  enum: { name: string; value: number }[] | null;
  /** Whether the ECU uses it now (`active` from a server that does not say). */
  availability: VariableAvailability;
}

/** Result of a write (the `operation` notification, and `variables.operations[]` of the summary). */
export interface OperationReport {
  seq: number;
  /** sent, queued (in progress). Once settled: applied, late, rejected, cancelled, invalid, busy, unknown, mixed. */
  state: string;
  done: boolean;
  peers: Record<
    string,
    {
      state: string;
      applied_at_ms: number | null;
      late: boolean;
      reason: string | null;
      /** How many of the participant's writes took effect, from the first (null: not known). */
      applied_writes: number | null;
      /** Position (from 0) of the write `reason` is about (null: none, or not known). */
      failed_write: number | null;
    }
  >;
}

/** `variables` of the summary: state of the variable API, variables per participant, recent operations. */
export interface VariablesSummary {
  state: Open<'off' | 'connecting' | 'ready' | 'failed' | 'ended'>;
  reason: string | null;
  peers: { name: string; connected: boolean; variables: VariableSummary[] }[];
  peers_omitted: number;
  variables_omitted: number;
  /** Every unsettled operation (those the server keeps), and the recent operations. */
  operations: OperationReport[];
  /** Every operation numbered at or above this is in operations (null from a server that does not say). */
  operations_from_seq: number | null;
  /** Number of unsettled operations the server could not keep (normally 0). */
  operations_open_omitted: number;
}

export const readOperationReport = (
  value: unknown,
  path: string,
  u?: Unreadable,
): OperationReport => {
  const f = object(value, path);
  return {
    seq: field(f, path, 'seq', safeInteger),
    state: field(f, path, 'state', string),
    done: field(f, path, 'done', lenient(boolean, false, u)),
    peers: field(
      f,
      path,
      'peers',
      soft(
        partlyRecord((v, p) => {
          const t = object(v, p);
          return {
            state: field(t, p, 'state', lenient(string, 'unknown', u)),
            applied_at_ms: field(t, p, 'applied_at_ms', soft(nullable(number), null, u)),
            late: field(t, p, 'late', soft(boolean, false, u)),
            reason: field(t, p, 'reason', soft(nullable(string), null, u)),
            applied_writes: field(
              t,
              p,
              'applied_writes',
              soft(nullable(nonNegativeInteger), null, u),
            ),
            failed_write: field(t, p, 'failed_write', soft(nullable(nonNegativeInteger), null, u)),
          };
        }, u),
        {},
        u,
      ),
    ),
  };
};

const readEnumItem: Reader<{ name: string; value: number }> = (value, path) => {
  const item = object(value, path);
  return { name: field(item, path, 'name', string), value: field(item, path, 'value', number) };
};

const readVariableSummary = (value: unknown, path: string, u?: Unreadable): VariableSummary => {
  const f = object(value, path);
  return {
    name: field(f, path, 'name', string),
    type: field(f, path, 'type', lenient(string, '', u)),
    role: field(f, path, 'role', soft(string, 'output', u)),
    writable: field(f, path, 'writable', soft(boolean, false, u)),
    builtin: field(f, path, 'builtin', soft(boolean, false, u)),
    unit: field(f, path, 'unit', soft(string, '', u)),
    min: field(f, path, 'min', soft(nullable(number), null, u)),
    max: field(f, path, 'max', soft(nullable(number), null, u)),
    step: field(f, path, 'step', soft(nullable(number), null, u)),
    description: field(f, path, 'description', soft(string, '', u)),
    enum: field(
      f,
      path,
      'enum',
      soft(
        nullable((v, p) => {
          if (!Array.isArray(v)) throw new ProtocolError(p, 'an array');
          return items(readEnumItem, u)(v, p);
        }),
        null,
        u,
      ),
    ),
    availability: readAvailability(f['availability']),
  };
};

/** Reads `variables` of a summary (present in `hello` and HTTP summaries, absent from `session` notifications). */
export const readVariablesSummary = (value: unknown): VariablesSummary =>
  readVariablesReport(value, 'variables');

export const readVariablesReport = (
  value: unknown,
  path: string,
  u?: Unreadable,
): VariablesSummary => {
  const f = object(value, path);
  return {
    state: field(f, path, 'state', lenient(string, 'unknown', u)),
    reason: field(f, path, 'reason', soft(nullable(string), null, u)),
    peers: field(
      f,
      path,
      'peers',
      soft(
        items((v, p) => {
          const peer = object(v, p);
          return {
            name: field(peer, p, 'name', string),
            connected: field(peer, p, 'connected', soft(boolean, false, u)),
            variables: field(
              peer,
              p,
              'variables',
              soft(
                items((item, ip) => readVariableSummary(item, ip, u), u),
                [],
                u,
              ),
            ),
          };
        }, u),
        [],
        u,
      ),
    ),
    peers_omitted: field(f, path, 'peers_omitted', soft(nonNegativeInteger, 0, u)),
    variables_omitted: field(f, path, 'variables_omitted', soft(nonNegativeInteger, 0, u)),
    operations: field(
      f,
      path,
      'operations',
      soft(
        items((item, ip) => readOperationReport(item, ip, u), u),
        [],
        u,
      ),
    ),
    operations_from_seq: field(
      f,
      path,
      'operations_from_seq',
      soft(nullable(safeInteger), null, u),
    ),
    operations_open_omitted: field(
      f,
      path,
      'operations_open_omitted',
      soft(nonNegativeInteger, 0, u),
    ),
  };
};

const readVariables = readVariablesReport;

/** The `values` notification: the last values of the watched variables, and when they are from. */
export interface ValuesMessage {
  type: 'values';
  /** id of the watch. */
  id: number;
  watch_id: number;
  run_id: string;
  /** The controller's virtual time (ms; null if unknown). */
  sim_ms: number | null;
  /** true: paused, and the values include every step that began before sim_ms. */
  paused: boolean;
  /**
   * Per participant, the virtual time of the step that read the values, and the values (null for a non-finite real).
   */
  peers: Record<string, { sample_ms: number; values: Record<string, number | boolean | null> }>;
}

/**
 * Notifications the screen sends after authentication: start a variable watch (replacing one with the same id), or stop
 * it.
 */
export type WatchMessage =
  | {
      type: 'watch';
      id: number;
      variables: 'all' | { peer: string; name: string }[];
      period_ms?: number;
    }
  | { type: 'unwatch'; id: number };

/**
 * The first message sent right after connecting. With instance, run_id and after_stream_seq, the server resends from
 * where that left off.
 */
export interface AuthMessage {
  type: 'auth';
  token: string;
  instance?: string;
  run_id?: string;
  after_stream_seq?: number;
}

/** replay of hello: where the resend starts (null: from the beginning). */
export interface Replay {
  after_stream_seq: number | null;
}

const readReplay: Reader<Replay> = (value, path) => {
  const f = object(value, path);
  return { after_stream_seq: field(f, path, 'after_stream_seq', nullable(integer)) };
};

/** dropped: how much was not sent to this screen. */
export interface Dropped {
  type: 'dropped';
  stream_seq?: number;
  run_id: string | null;
  /**
   * not-kept: the server no longer holds it (before the resend); slow-client: the screen read too slowly and the server
   * dropped some of what it was to send.
   */
  reason: Open<'not-kept' | 'slow-client'>;
  /** Per source, the number of log lines dropped. */
  log: Record<string, number>;
  /** Sources whose count is only a lower bound (more may have been dropped). */
  at_least: string[];
  /** Number of other events dropped. */
  events: number;
}

export type ServerMessage =
  /**
   * Right after connecting (and after resync): summary of the current session, and a description of the resend that
   * follows.
   */
  | {
      type: 'hello';
      instance: string;
      stream_seq?: number;
      session: SessionSummary | null;
      /** What the server accepts now; also there when `session` is null. null from a server that does not say. */
      allowed: ServerAllowed | null;
      replay: Replay | null;
      runtime?: RuntimeStatus | null;
    }
  | { type: 'runtime'; stream_seq?: number; runtime: RuntimeStatus }
  /**
   * What the server accepts changed with no `session` to carry it (a start begins or fails, the server begins to end).
   * run_id is the current run's id (null if none). Other changes arrive in the summary.
   */
  | { type: 'allowed'; stream_seq?: number; run_id: string | null; allowed: ServerAllowed }
  /** A launcher event (resent log lines as well as new events). */
  | { type: 'event'; stream_seq?: number; run_id: string; event: LauncherEvent }
  /** The resend has finished. */
  | { type: 'synced'; stream_seq?: number; run_id: string | null; last_seq: number | null }
  /** The session summary changed (started, stop requested, the launcher exited, the run ended). */
  | { type: 'session'; stream_seq?: number; session: SessionSummary }
  /**
   * A server notice (a gap in seq, an invalid line from the launcher, an end without a result, failed authentication
   * and so on).
   */
  | ({ type: 'error'; stream_seq?: number; run_id: string | null } & ServerProblem)
  /** How much was not sent. */
  | Dropped
  /** The screen read too slowly and messages were dropped. Everything is sent again, starting with hello. */
  | { type: 'resync'; message: string }
  /** The state or the list of the variable API changed (also once right after a run starts). */
  | { type: 'variables'; stream_seq?: number; run_id: string; variables: VariablesSummary }
  /** Values of the watched variables. */
  | ValuesMessage
  /** The result of a write changed. */
  | ({ type: 'operation'; stream_seq?: number; run_id: string } & OperationReport)
  /**
   * Whether ECUs use their variables changed. For each participant listed, the state of every variable it reports
   * (replaces what came before for that participant; a variable not listed is `active`).
   */
  | {
      type: 'availability';
      stream_seq?: number;
      run_id: string;
      peers: Record<string, Record<string, VariableAvailability>>;
    };

/**
 * Reads one WebSocket notification. Unknown notifications, and notifications wrapping an unknown event, are null
 * (skipped).
 */
export const readServerMessage = (value: unknown): ServerMessage | null => {
  const path = 'message';
  const f = object(value, path);
  const type = field(f, path, 'type', string);
  const streamSeq =
    f['stream_seq'] === undefined ? undefined : field(f, path, 'stream_seq', nonNegativeInteger);
  const seqField = streamSeq === undefined ? {} : { stream_seq: streamSeq };
  switch (type) {
    case 'hello': {
      version(f, path, 'vehicle_sil_gui', PROTOCOL_VERSION);
      const runtime = field(f, path, 'runtime', optional(nullable(readRuntimeStatus), undefined));
      return {
        type,
        ...seqField,
        instance: field(f, path, 'instance', nonEmptyString),
        session: field(f, path, 'session', nullable(readSessionSummary)),
        allowed: field(f, path, 'allowed', optional(nullable(readServerAllowed), null)),
        replay: field(f, path, 'replay', nullable(readReplay)),
        ...(runtime === undefined ? {} : { runtime }),
      };
    }
    case 'runtime':
      return { type, ...seqField, runtime: field(f, path, 'runtime', readRuntimeStatus) };
    case 'event': {
      const event = field(f, path, 'event', (v, p) => readLauncherEvent(v, p, true));
      return (
        event && { type, ...seqField, run_id: field(f, path, 'run_id', nonEmptyString), event }
      );
    }
    case 'synced':
      return {
        type,
        ...seqField,
        run_id: field(f, path, 'run_id', nullable(nonEmptyString)),
        last_seq: field(f, path, 'last_seq', nullable(integer)),
      };
    case 'session':
      return { type, ...seqField, session: field(f, path, 'session', readSessionSummary) };
    case 'error':
      return {
        type,
        ...seqField,
        run_id: field(f, path, 'run_id', nullable(nonEmptyString)),
        ...readServerProblem(value, path),
      };
    case 'dropped':
      return {
        type,
        ...seqField,
        run_id: field(f, path, 'run_id', nullable(nonEmptyString)),
        reason: field(f, path, 'reason', string),
        log: field(f, path, 'log', record(integer)),
        at_least: field(f, path, 'at_least', array(string)),
        events: field(f, path, 'events', integer),
      };
    case 'allowed':
      return {
        type,
        ...seqField,
        run_id: field(f, path, 'run_id', nullable(nonEmptyString)),
        allowed: field(f, path, 'allowed', readServerAllowed),
      };
    case 'resync':
      return { type, message: field(f, path, 'message', optional(string, '')) };
    case 'variables':
      return {
        type,
        ...seqField,
        run_id: field(f, path, 'run_id', nonEmptyString),
        variables: field(f, path, 'variables', readVariables),
      };
    case 'values': {
      const watchId =
        f['watch_id'] !== undefined
          ? field(f, path, 'watch_id', integer)
          : field(f, path, 'id', integer);
      return {
        type,
        id: watchId,
        watch_id: watchId,
        run_id: field(f, path, 'run_id', nonEmptyString),
        sim_ms: field(f, path, 'sim_ms', nullable(number)),
        paused: field(f, path, 'paused', boolean),
        peers: field(
          f,
          path,
          'peers',
          record((v, p) => {
            const peer = object(v, p);
            return {
              sample_ms: field(peer, p, 'sample_ms', number),
              values: field(
                peer,
                p,
                'values',
                record((x, xp) => {
                  if (x !== null && typeof x !== 'boolean') return number(x, xp);
                  return x;
                }),
              ),
            };
          }),
        ),
      };
    }
    case 'operation':
      return {
        type,
        ...seqField,
        run_id: field(f, path, 'run_id', nonEmptyString),
        ...readOperationReport(value, path),
      };
    case 'availability':
      return {
        type,
        ...seqField,
        run_id: field(f, path, 'run_id', nonEmptyString),
        peers: field(
          f,
          path,
          'peers',
          record((v, p) => record((x) => readAvailability(x))(v, p)),
        ),
      };
    default:
      return null;
  }
};
