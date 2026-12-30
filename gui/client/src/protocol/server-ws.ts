/**
 * WebSocket message shapes and readers, plus variable/operation wire summaries carried over WebSocket and summaries.
 */

import {
  Open,
  ProtocolError,
  Reader,
  Unreadable,
  array,
  bigIntOn,
  boolean,
  field,
  integer,
  items,
  lenient,
  nullable,
  nullableBigIntField,
  number,
  object,
  optional,
  record,
  soft,
  string,
  uint53,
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
import {
  CanDropCounts,
  CanMonitorMeta,
  CanMonitorSummary,
  CanSummary,
  RetainedTimelineSummary,
  SessionSummary,
  readCanDropCounts,
  readCanMonitorMeta,
  readCanMonitorSummary,
  readCanSummary,
  readSessionSummary,
  readTimelinesField,
} from './server-session';

/**
 * Whether the ECU uses a variable now (information only; it never changes how the variable is read or written).
 * unknown: the ECU has not said yet; active: in use (also every variable that does not report it); inactive: not used
 * by the ECU now.
 */
export type VariableAvailability = 'unknown' | 'active' | 'inactive';

/** Reads a required availability value (`'active'`, `'inactive'`, or `'unknown'`). */
export const readAvailability: Reader<VariableAvailability> = (value, path) => {
  if (value === 'active' || value === 'inactive' || value === 'unknown') return value;
  throw new ProtocolError(path, '"active", "inactive", or "unknown"');
};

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
  /** Whether the ECU uses it now. */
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

/** Exact machine-readable failure codes for `VariablesSummary.initial` when `state === 'failed'`. */
export type InitialCatalogCode =
  | 'missing-agent'
  | 'not-confirmed'
  | 'incompatible'
  | 'ended'
  | 'catalog-limit'
  | 'catalog-invalid'
  | 'connection-changed'
  | 'protocol';

const INITIAL_CATALOG_CODES: ReadonlySet<string> = new Set<InitialCatalogCode>([
  'missing-agent',
  'not-confirmed',
  'incompatible',
  'ended',
  'catalog-limit',
  'catalog-invalid',
  'connection-changed',
  'protocol',
]);

/** Authoritative initial-catalog status derived by the GUI server from C++ StartCatalog proof. */
export type InitialCatalogStatus =
  | { readonly state: 'pending' }
  | { readonly state: 'ready' }
  | {
      readonly state: 'failed';
      readonly code: InitialCatalogCode;
      readonly peer: string | null;
      readonly reason: string | null;
    };

/** Strictly reads `VariablesSummary.initial`. Never falls back to `Open<T>` or defaults. */
export const readInitialCatalogStatus: Reader<InitialCatalogStatus> = (value, path) => {
  const f = object(value, path);
  const state = field(f, path, 'state', string);
  if (state === 'pending' || state === 'ready') {
    if (f['code'] !== undefined && f['code'] !== null) {
      throw new ProtocolError(`${path}.code`, 'absent or null when initial.state is not "failed"');
    }
    if (f['peer'] !== undefined && f['peer'] !== null) {
      throw new ProtocolError(`${path}.peer`, 'absent or null when initial.state is not "failed"');
    }
    if (f['reason'] !== undefined && f['reason'] !== null) {
      throw new ProtocolError(
        `${path}.reason`,
        'absent or null when initial.state is not "failed"',
      );
    }
    return { state };
  }
  if (state === 'failed') {
    const code = field(f, path, 'code', string);
    if (!INITIAL_CATALOG_CODES.has(code)) {
      throw new ProtocolError(`${path}.code`, 'a known InitialCatalogCode');
    }
    const peer = field(f, path, 'peer', nullable(nonEmptyString));
    const reason = field(f, path, 'reason', nullable(string));
    return {
      state: 'failed',
      code: code as InitialCatalogCode,
      peer,
      reason,
    };
  }
  throw new ProtocolError(`${path}.state`, '"pending", "ready", or "failed"');
};

/** `variables` of the summary: state of the variable API, variables per participant, recent operations. */
export interface VariablesSummary {
  state: Open<'connecting' | 'ready' | 'failed' | 'ended'>;
  reason: string | null;
  initial: InitialCatalogStatus;
  peers: {
    name: string;
    connected: boolean;
    step0_eligible: boolean;
    incarnation?: string;
    connection_id?: number;
    variables: VariableSummary[];
  }[];
  peers_omitted: number;
  variables_omitted: number;
  /** Every unsettled operation (those the server keeps), and the recent operations. */
  operations: OperationReport[];
  /** Every operation numbered at or above this is in operations. */
  operations_from_seq: number;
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
    name: field(f, path, 'name', u ? string : nonEmptyString),
    type: field(f, path, 'type', lenient(string, '', u)),
    role: u ? field(f, path, 'role', soft(string, 'output', u)) : field(f, path, 'role', string),
    writable: u
      ? field(f, path, 'writable', soft(boolean, false, u))
      : field(f, path, 'writable', boolean),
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
    availability: field(f, path, 'availability', lenient(readAvailability, 'unknown', u)),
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
  const initial = field(f, path, 'initial', readInitialCatalogStatus);
  const readPeer = (v: unknown, p: string) => {
    const peer = object(v, p);
    const step0Eligible = field(peer, p, 'step0_eligible', boolean);
    const incarnation =
      peer['incarnation'] === undefined
        ? undefined
        : field(peer, p, 'incarnation', u ? soft(string, undefined, u) : string);
    const connectionId =
      peer['connection_id'] === undefined
        ? undefined
        : field(
            peer,
            p,
            'connection_id',
            u ? soft(nonNegativeInteger, undefined, u) : nonNegativeInteger,
          );
    return {
      name: field(peer, p, 'name', nonEmptyString),
      connected: u
        ? field(peer, p, 'connected', soft(boolean, false, u))
        : field(peer, p, 'connected', boolean),
      step0_eligible: step0Eligible,
      ...(incarnation !== undefined ? { incarnation } : {}),
      ...(connectionId !== undefined ? { connection_id: connectionId } : {}),
      variables: u
        ? field(
            peer,
            p,
            'variables',
            soft(
              items((item, ip) => readVariableSummary(item, ip, u), u),
              [],
              u,
            ),
          )
        : field(
            peer,
            p,
            'variables',
            array((item, ip) => readVariableSummary(item, ip)),
          ),
    };
  };
  const readPeers: Reader<VariablesSummary['peers']> = u
    ? (v, p) => {
        if (!Array.isArray(v)) {
          u.add(p);
          return [];
        }
        const out: VariablesSummary['peers'] = [];
        v.forEach((item, i) => {
          const itemPath = `${p}[${i}]`;
          if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
            // `step0_eligible` is always strictly required on peer objects.
            field(item as Record<string, unknown>, itemPath, 'step0_eligible', boolean);
          }
          try {
            out.push(readPeer(item, itemPath));
          } catch (error) {
            if (!(error instanceof ProtocolError)) throw error;
            u.add(error.path);
          }
        });
        return out;
      }
    : array(readPeer);

  const summary: VariablesSummary = {
    state: field(f, path, 'state', lenient(string, 'unknown', u)),
    reason: u
      ? field(f, path, 'reason', soft(nullable(string), null, u))
      : field(f, path, 'reason', nullable(string)),
    initial,
    peers: field(f, path, 'peers', readPeers),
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
    operations_from_seq: field(f, path, 'operations_from_seq', lenient(safeInteger, 0, u)),
    operations_open_omitted: field(
      f,
      path,
      'operations_open_omitted',
      soft(nonNegativeInteger, 0, u),
    ),
  };
  if (u && initial.state === 'ready' && u.parts.length > 0) {
    throw new ProtocolError(path, 'complete variables payload when initial.state is "ready"');
  }
  return summary;
};

const readVariables = readVariablesReport;

/** The `values` notification: the last values of the watched variables, and when they are from. */
export interface ValuesMessage {
  type: 'values';
  /** id of the watch. */
  watch_id: number;
  run_id: string;
  /** The controller's virtual time from the read that produced this frame (ms; null if unconfirmed). */
  sim_ms: number | null;
  /** The controller's virtual time in nanoseconds from the read that produced this frame (null if unconfirmed). */
  sim_ns?: bigint | null;
  /** Monotonic time_epoch from the read that produced this frame (null if unconfirmed). */
  time_epoch?: number | null;
  /** true: paused, and the values include every step that began before sim_ms. */
  paused: boolean;
  /** true while paused before the first step (`start_paused` pre-start hold); omitted otherwise. */
  holding?: boolean;
  /**
   * Per participant, the virtual time of the step that read the values, and the values (null for a non-finite real).
   */
  peers: Record<
    string,
    {
      sample_ms: number;
      sample_ns?: bigint | null;
      sample_seq?: bigint | null;
      sample_connection_id?: number;
      values: Record<string, number | boolean | null>;
    }
  >;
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

/** Compact wire tuple for one live CAN frame in `can_frames`: `[frame_seq, at_ms, net_idx, id, flags, dlc, data_hex]`. */
export type CanFrameTuple = readonly [
  frame_seq: number,
  at_ms: number | null,
  net_idx: number,
  id: number,
  flags: number,
  dlc: number,
  data_hex: string,
];

/** Notifications the screen sends to opt in or out of throttled live CAN frame batches. */
export type WatchCanMessage =
  | {
      type: 'watch_can';
      run_id?: string | null;
      after_seq?: number;
      period_ms?: number;
    }
  | { type: 'unwatch_can' };

/** The `can_status` notification: live CAN trace state transition (`off`/`waiting`/`recording`/`ended`). */
export interface CanStatusMessage {
  type: 'can_status';
  stream_seq: number;
  run_id: string;
  can: CanSummary;
  /** Present when the CAN trace comes from a standalone external monitor rather than a simulation run. */
  monitor?: CanMonitorMeta | null;
}

/** The `can_frames` notification (outside `stream_seq`): throttled live CAN frames for a watching client. */
export interface CanFramesMessage {
  type: 'can_frames';
  run_id: string;
  networks: string[];
  frames: CanFrameTuple[];
  dropped: CanDropCounts;
  client_dropped: number;
  kept_frames?: number;
  oldest_seq?: number | null;
  latest_seq: number;
  has_more: boolean;
}

const readCanFrameTuple: Reader<CanFrameTuple> = (value, path) => {
  if (!Array.isArray(value) || value.length !== 7) {
    throw new ProtocolError(path, 'a 7-element CAN frame tuple');
  }
  const seq = nonNegativeInteger(value[0], `${path}[0]`);
  if (seq < 1) throw new ProtocolError(`${path}[0]`, 'a positive integer');
  const atMs = nullable(number)(value[1], `${path}[1]`);
  const netIdx = nonNegativeInteger(value[2], `${path}[2]`);
  const id = nonNegativeInteger(value[3], `${path}[3]`);
  const flags = nonNegativeInteger(value[4], `${path}[4]`);
  const dlc = nonNegativeInteger(value[5], `${path}[5]`);
  const dataHex = string(value[6], `${path}[6]`);
  return [seq, atMs, netIdx, id, flags, dlc, dataHex];
};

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
      stream_seq: number;
      session: SessionSummary | null;
      /** What the server accepts now; also there when `session` is null. */
      allowed: ServerAllowed;
      replay: Replay | null;
      runtime: RuntimeStatus;
      /** Active or most recent standalone external CAN monitor summary when it owns the CAN feed. */
      can_monitor?: CanMonitorSummary | null;
      /** Retained timelines currently held by the GUI server (oldest first). */
      timelines?: RetainedTimelineSummary[];
      /** GUI server capability features advertised on WebSocket `hello`. */
      features: string[];
    }
  | { type: 'runtime'; stream_seq: number; runtime: RuntimeStatus }
  /**
   * What the server accepts changed with no `session` to carry it (a start begins or fails, the server begins to end).
   * run_id is the current run's id (null if none). Other changes arrive in the summary.
   */
  | { type: 'allowed'; stream_seq: number; run_id: string | null; allowed: ServerAllowed }
  /** A launcher event (resent log lines as well as new events). */
  | { type: 'event'; stream_seq: number; run_id: string; event: LauncherEvent }
  /** The resend has finished. */
  | { type: 'synced'; stream_seq: number; run_id: string | null; last_seq: number | null }
  /** The session summary changed (started, stop requested, the launcher exited, the run ended). */
  | {
      type: 'session';
      stream_seq: number;
      session: SessionSummary;
      timelines?: RetainedTimelineSummary[];
    }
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
  | { type: 'variables'; stream_seq: number; run_id: string; variables: VariablesSummary }
  /** Values of the watched variables. */
  | ValuesMessage
  /** The result of a write changed. */
  | ({ type: 'operation'; stream_seq: number; run_id: string } & OperationReport)
  /**
   * Whether ECUs use their variables changed. For each participant listed, the state of every variable it reports
   * (replaces what came before for that participant; a variable not listed is `active`).
   */
  | {
      type: 'availability';
      stream_seq: number;
      run_id: string;
      peers: Record<string, Record<string, VariableAvailability>>;
    }
  /** Live CAN capture status transition. */
  | CanStatusMessage
  /** Throttled live CAN frame batch (sent only to clients that opted in with `watch_can`). */
  | CanFramesMessage;

/**
 * Reads one WebSocket notification. Unknown notifications, and notifications wrapping an unknown event, are null
 * (skipped).
 */
export const readServerMessage = (value: unknown): ServerMessage | null => {
  const path = 'message';
  const f = object(value, path);
  const type = field(f, path, 'type', string);
  const readStreamSeq = () => field(f, path, 'stream_seq', nonNegativeInteger);
  switch (type) {
    case 'hello': {
      version(f, path, 'vehicle_sil_gui', PROTOCOL_VERSION);
      const session = field(f, path, 'session', nullable(readSessionSummary));
      const rawSession = f['session'];
      if (
        rawSession !== null &&
        typeof rawSession === 'object' &&
        !Array.isArray(rawSession) &&
        (rawSession as Record<string, unknown>)['variables'] !== undefined
      ) {
        readVariablesReport(
          (rawSession as Record<string, unknown>)['variables'],
          `${path}.session.variables`,
        );
      }
      return {
        type,
        stream_seq: readStreamSeq(),
        instance: field(f, path, 'instance', nonEmptyString),
        session,
        allowed: field(f, path, 'allowed', readServerAllowed),
        replay: field(f, path, 'replay', nullable(readReplay)),
        runtime: field(f, path, 'runtime', readRuntimeStatus),
        ...(f['can_monitor'] === undefined
          ? {}
          : {
              can_monitor: field(
                f,
                path,
                'can_monitor',
                nullable((v, p) => readCanMonitorSummary(v, p)),
              ),
            }),
        timelines: f['timelines'] === undefined ? [] : readTimelinesField(f, path),
        features:
          f['features'] === undefined ? [] : field(f, path, 'features', array(nonEmptyString)),
      };
    }
    case 'runtime':
      return {
        type,
        stream_seq: readStreamSeq(),
        runtime: field(f, path, 'runtime', readRuntimeStatus),
      };
    case 'event': {
      const event = field(f, path, 'event', (v, p) => readLauncherEvent(v, p, true));
      return (
        event && {
          type,
          stream_seq: readStreamSeq(),
          run_id: field(f, path, 'run_id', nonEmptyString),
          event,
        }
      );
    }
    case 'synced':
      return {
        type,
        stream_seq: readStreamSeq(),
        run_id: field(f, path, 'run_id', nullable(nonEmptyString)),
        last_seq: field(f, path, 'last_seq', nullable(integer)),
      };
    case 'session':
      return {
        type,
        stream_seq: readStreamSeq(),
        session: field(f, path, 'session', readSessionSummary),
        ...(f['timelines'] === undefined ? {} : { timelines: readTimelinesField(f, path) }),
      };
    case 'error':
      return {
        type,
        ...(f['stream_seq'] === undefined ? {} : { stream_seq: readStreamSeq() }),
        run_id: field(f, path, 'run_id', nullable(nonEmptyString)),
        ...readServerProblem(value, path),
      };
    case 'dropped':
      return {
        type,
        run_id: field(f, path, 'run_id', nullable(nonEmptyString)),
        reason: field(f, path, 'reason', string),
        log: field(f, path, 'log', record(integer)),
        at_least: field(f, path, 'at_least', array(string)),
        events: field(f, path, 'events', integer),
      };
    case 'allowed':
      return {
        type,
        stream_seq: readStreamSeq(),
        run_id: field(f, path, 'run_id', nullable(nonEmptyString)),
        allowed: field(f, path, 'allowed', readServerAllowed),
      };
    case 'resync':
      return { type, message: field(f, path, 'message', optional(string, '')) };
    case 'variables':
      return {
        type,
        stream_seq: readStreamSeq(),
        run_id: field(f, path, 'run_id', nonEmptyString),
        variables: field(f, path, 'variables', readVariables),
      };
    case 'values': {
      const simNs =
        f['sim_ns'] === undefined ? undefined : nullableBigIntField(f, 'sim_ns', `${path}.sim_ns`);
      const timeEpoch =
        f['time_epoch'] === undefined ? undefined : field(f, path, 'time_epoch', nullable(uint53));
      const holding = f['holding'] === undefined ? undefined : field(f, path, 'holding', boolean);
      return {
        type,
        watch_id: field(f, path, 'watch_id', integer),
        run_id: field(f, path, 'run_id', nonEmptyString),
        sim_ms: field(f, path, 'sim_ms', nullable(number)),
        ...(simNs === undefined ? {} : { sim_ns: simNs }),
        ...(timeEpoch === undefined ? {} : { time_epoch: timeEpoch }),
        paused: field(f, path, 'paused', boolean),
        ...(holding === undefined ? {} : { holding }),
        peers: field(
          f,
          path,
          'peers',
          record((v, p) => {
            const peer = object(v, p);
            const readSampleSeq = bigIntOn(peer, 'sample_seq');
            const sampleNs =
              peer['sample_ns'] === undefined
                ? undefined
                : nullableBigIntField(peer, 'sample_ns', `${p}.sample_ns`);
            const sampleSeq =
              peer['sample_seq'] === undefined
                ? undefined
                : field(
                    peer,
                    p,
                    'sample_seq',
                    nullable((sv, sp) => {
                      const n = readSampleSeq(sv, sp);
                      if (n < 1n) throw new ProtocolError(sp, 'a positive integer');
                      return n;
                    }),
                  );
            return {
              sample_ms: field(peer, p, 'sample_ms', number),
              ...(peer['sample_connection_id'] === undefined
                ? {}
                : { sample_connection_id: field(peer, p, 'sample_connection_id', uint53) }),
              ...(sampleNs === undefined ? {} : { sample_ns: sampleNs }),
              ...(sampleSeq === undefined ? {} : { sample_seq: sampleSeq }),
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
        stream_seq: readStreamSeq(),
        run_id: field(f, path, 'run_id', nonEmptyString),
        ...readOperationReport(value, path),
      };
    case 'availability':
      return {
        type,
        stream_seq: readStreamSeq(),
        run_id: field(f, path, 'run_id', nonEmptyString),
        peers: field(
          f,
          path,
          'peers',
          record((v, p) => record(readAvailability)(v, p)),
        ),
      };
    case 'can_status':
      return {
        type,
        stream_seq: readStreamSeq(),
        run_id: field(f, path, 'run_id', nonEmptyString),
        can: field(f, path, 'can', (v, p) => readCanSummary(v, p)),
        ...(f['monitor'] === undefined
          ? {}
          : {
              monitor: field(
                f,
                path,
                'monitor',
                nullable((v, p) => readCanMonitorMeta(v, p)),
              ),
            }),
      };
    case 'can_frames':
      return {
        type,
        run_id: field(f, path, 'run_id', nonEmptyString),
        networks: field(f, path, 'networks', array(string)),
        frames: field(f, path, 'frames', array(readCanFrameTuple)),
        dropped: field(f, path, 'dropped', (v, p) => readCanDropCounts(v, p)),
        client_dropped: field(f, path, 'client_dropped', nonNegativeInteger),
        ...(f['kept_frames'] === undefined
          ? {}
          : { kept_frames: field(f, path, 'kept_frames', nonNegativeInteger) }),
        ...(f['oldest_seq'] === undefined
          ? {}
          : { oldest_seq: field(f, path, 'oldest_seq', nullable(nonNegativeInteger)) }),
        latest_seq: field(f, path, 'latest_seq', nonNegativeInteger),
        has_more: field(f, path, 'has_more', boolean),
      };
    default:
      return null;
  }
};
