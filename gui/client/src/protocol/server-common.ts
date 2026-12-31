/**
 * Shared protocol version, common GUI server types, and internal reader helpers used across
 * the server HTTP, session, dashboard, and WebSocket protocol modules.
 */

import {
  Open,
  ProtocolError,
  Reader,
  Unreadable,
  boolean,
  field,
  lenient,
  nullable,
  object,
  optional,
  record,
  string,
} from './read';
import { Caution, Finding, readCaution, readFinding } from './launcher';

/**
 * The version of the GUI server's API that this library reads (`vehicle_sil_gui` of `api/app` and `hello`). It does not
 * read a hello or an api/app of another version (their fields may mean something else). When to raise the version:
 * "Versioning and compatibility" in gui/protocol/README.md.
 */
export const PROTOCOL_VERSION = 7;

/** Required server feature advertising per-peer sample connection provenance (`sample_connection_id`). */
export const SAMPLE_PROVENANCE_FEATURE = 'sample-provenance-v1';

// --- Internal reader helpers (not re-exported by protocol/server.ts) -----------------------------

export const nonEmptyString: Reader<string> = (value, path) => {
  if (typeof value !== 'string' || !value) throw new ProtocolError(path, 'a non-empty string');
  return value;
};

export const safeInteger: Reader<number> = (value, path) => {
  if (!Number.isSafeInteger(value)) throw new ProtocolError(path, 'an integer');
  return value as number;
};

export const nonNegativeInteger: Reader<number> = (value, path) => {
  const n = safeInteger(value, path);
  if (n < 0) throw new ProtocolError(path, 'a non-negative integer');
  return n;
};

export const positiveInteger: Reader<number> = (value, path) => {
  const n = safeInteger(value, path);
  if (n < 1) throw new ProtocolError(path, 'a positive integer');
  return n;
};

/** Reads the per-source counts, only those that are readable. */
export function partlyRecord<T>(read: Reader<T>, u?: Unreadable): Reader<Record<string, T>> {
  if (!u) return record(read);
  return (value, path) => {
    const entries: [string, T][] = [];
    for (const [key, item] of Object.entries(object(value, path))) {
      const read1 = lenient(read, undefined, u)(item, `${path}.${key}`);
      if (read1 !== undefined) entries.push([key, read1]);
    }
    return Object.fromEntries(entries);
  };
}

// --- GUI server: common types and readers --------------------------------------------------------

/** What the launcher does once a scenario passes. */
export type AfterScenario = 'stop' | 'pause';

/**
 * A server notice (an API error, a WebSocket error, problems of the session). message is shown in English, unchanged.
 */
export interface ServerProblem {
  code: string;
  message: string;
  /** For launcher-stderr, the number of lines dropped at this point (`detail.skipped`). Other notices lack it. */
  skipped?: number;
  /** For `check-failed`, the findings of the check that refused the start (`detail.findings`; unreadable ones left out). */
  findings?: Finding[];
  /** For `write-timeout` and `write-failed` after an operation number was assigned (`detail.operation`). */
  operation?: number;
  /** Last known operation state on `write-timeout` / `write-failed` (`detail.state`, e.g. `'sent'`). */
  state?: string;
  /** Structured sub-reason on errors such as `unsupported` (`detail.reason`, e.g. `'inline-timeline'`). */
  reason?: string;
  /** Whether the server had mutated run state before failing (`detail.mutated`, if reported). */
  mutated?: boolean | null;
  /** Structured error detail payload from the server (`error.detail`), preserved when non-null. */
  detail?: unknown;
}

/** Reads a server notice (`{code, message, detail}`). The `error` in an HTTP error has the same shape. */
export const readServerProblem: Reader<ServerProblem> = (value, path) => {
  const f = object(value, path);
  const problem: ServerProblem = {
    code: field(f, path, 'code', string),
    message: field(f, path, 'message', string),
  };
  // The contents of detail differ by code. Preserve non-null detail verbatim for typed extractors,
  // and lift common fields when their shape fits.
  const detail = f['detail'];
  if (detail !== undefined && detail !== null) {
    problem.detail = detail;
  }
  if (typeof detail === 'object' && detail !== null && 'skipped' in detail) {
    const skipped = detail.skipped;
    if (typeof skipped === 'number' && Number.isSafeInteger(skipped) && skipped >= 0) {
      problem.skipped = skipped;
    }
  }
  if (typeof detail === 'object' && detail !== null && 'findings' in detail) {
    const list = detail.findings;
    if (Array.isArray(list)) {
      const findings: Finding[] = [];
      list.forEach((item, i) => {
        try {
          findings.push(readFinding(item, `${path}.detail.findings[${i}]`));
        } catch {
          // A finding that cannot be read is left out (the message already says what failed)
        }
      });
      problem.findings = findings;
    }
  }
  if (typeof detail === 'object' && detail !== null && 'operation' in detail) {
    const op = detail.operation;
    if (typeof op === 'number' && Number.isSafeInteger(op) && op >= 0) {
      problem.operation = op;
    } else if (typeof op === 'object' && op !== null && 'seq' in op) {
      const seq = (op as Record<string, unknown>)['seq'];
      if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) {
        problem.operation = seq;
      }
      const opState = (op as Record<string, unknown>)['state'];
      if (problem.state === undefined && typeof opState === 'string' && opState.length > 0) {
        problem.state = opState;
      }
    }
  }
  if (typeof detail === 'object' && detail !== null && 'state' in detail) {
    const st = detail.state;
    if (typeof st === 'string' && st.length > 0) {
      problem.state = st;
    }
  }
  if (typeof detail === 'object' && detail !== null && 'reason' in detail) {
    const reason = detail.reason;
    if (typeof reason === 'string' && reason.length > 0) {
      problem.reason = reason;
    }
  }
  if (typeof detail === 'object' && detail !== null && 'mutated' in detail) {
    const mutated = detail.mutated;
    if (typeof mutated === 'boolean' || mutated === null) {
      problem.mutated = mutated;
    }
  }
  return problem;
};

export type RuntimeMode = Open<'cold' | 'hot'>;

export type RuntimeState = Open<'idle' | 'preparing' | 'ready' | 'running' | 'resetting' | 'cold'>;

/** Persistent launcher status reported on `api/session`, `hello`, and `runtime` notifications. */
export interface RuntimeStatus {
  mode: RuntimeMode;
  state: RuntimeState;
  config: string | null;
  reason: string | null;
  message: string | null;
}

export const readRuntimeStatus: Reader<RuntimeStatus> = (value, path) => {
  const f = object(value, path);
  return {
    mode: field(f, path, 'mode', string),
    state: field(f, path, 'state', string),
    config: field(f, path, 'config', nullable(string)),
    reason: field(f, path, 'reason', nullable(string)),
    message: field(f, path, 'message', nullable(string)),
  };
};

/**
 * Whether this server takes one request now. `ok` says it would; `reason` is a code that stays the same (`null` if
 * ok), `message` one English sentence (`null` if ok).
 */
export interface ServerAllowedItem {
  ok: boolean;
  reason: string | null;
  message: string | null;
}

/** `save` of `allowed`: also `caution`, `{code, message}` when the server saves but there is something to know first. */
export interface ServerSaveItem extends ServerAllowedItem {
  /** `command-changes-allowed`: the server also saves edits that change the commands that run, and new files. */
  caution: Caution | null;
}

/**
 * What this server accepts now (`allowed` of the summary, of `hello` and of `api/session`). start: reasons
 * shutting-down, starting, already-running, launcher-unusable. stop and force: shutting-down, not-running,
 * already-stopping (stop), already-forced (force). save: shutting-down, save-disabled. What the launcher accepts is
 * `launcher_state.allowed`.
 */
export interface ServerAllowed {
  start: ServerAllowedItem;
  stop: ServerAllowedItem;
  force: ServerAllowedItem;
  /** POST api/config. */
  save: ServerSaveItem;
}

const readServerAllowedItem: Reader<ServerAllowedItem> = (value, path) => {
  const f = object(value, path);
  return {
    ok: field(f, path, 'ok', boolean),
    reason: field(f, path, 'reason', optional(nullable(string), null)),
    message: field(f, path, 'message', optional(nullable(string), null)),
  };
};

const readServerSaveItem: Reader<ServerSaveItem> = (value, path) => ({
  ...readServerAllowedItem(value, path),
  caution: field(object(value, path), path, 'caution', nullable(readCaution)),
});

export const readServerAllowed: Reader<ServerAllowed> = (value, path) => {
  const f = object(value, path);
  return {
    start: field(f, path, 'start', readServerAllowedItem),
    stop: field(f, path, 'stop', readServerAllowedItem),
    force: field(f, path, 'force', readServerAllowedItem),
    save: field(f, path, 'save', readServerSaveItem),
  };
};
