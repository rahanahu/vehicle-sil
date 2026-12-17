import type { ConnectionState } from './connection';
import type { AbortSignalLike } from './front-types';
import type { Open, VariableAvailability } from './protocol';
import type { SessionView } from './session-state';
import type { Readable } from './values';
import type { BindOptions, VariableBinding } from './variable-binding';

/**
 * Value of a variable: a number for reals, integers and enums, a boolean for bool. A non-finite real (NaN, infinity) is
 * null.
 */
export type VariableValue = number | boolean | null;

/** Names a variable: which ECU (peer), which variable. */
export interface VariableRef {
  peer: string;
  name: string;
}

/** Definition of a variable (from the ECU's declaration). */
export interface VariableInfo {
  name: string;
  type: Open<'bool' | 'integer' | 'real' | 'enum'>;
  /** input: writable during the run; parameter: writable only before the first step; output: read-only. */
  role: Open<'input' | 'output' | 'parameter'>;
  /** Whether it can be written (role is input or parameter). */
  writable: boolean;
  /** Whether vehicle-sil added the variable (`ecu.connected`, `peer.*`, `j1939.*`, `can.*`, `lin.*`, `eth.*`) rather than the ECU application declaring it. */
  builtin: boolean;
  unit: string;
  min: number | null;
  max: number | null;
  /** Suggested increment for editing (not enforced). */
  step: number | null;
  description: string;
  /** Items of an enum (when type is enum; null otherwise). */
  enum: { name: string; value: number }[] | null;
}

/** A participant that has variables. */
export interface VariablePeer {
  name: string;
  /** Whether it is connected to the Control Server now. */
  connected: boolean;
  variables: VariableInfo[];
}

/**
 * State of the variable API. unknown: not heard from the server yet; off: this run has no variables (reason says
 * why); connecting: connecting to the launcher's Control Server (also while reconnecting after a drop; reason says
 * why); ready: values can be read and written; failed: could not connect (reason says why); ended: the run has ended
 * (the values are the last ones).
 */
export type VariablesStatus = Open<'unknown' | 'off' | 'connecting' | 'ready' | 'failed' | 'ended'>;

/** List and state of the variables (of the current run). */
export interface VariablesState {
  /** Which run they belong to (null without a run). */
  readonly run_id: string | null;
  readonly status: VariablesStatus;
  /** Why the API is unavailable or cannot connect (the server's English text). null if none. */
  readonly reason: string | null;
  readonly peers: VariablePeer[];
  /**
   * Whether each ECU uses each variable now (participant, then variable name): information only (it changes neither
   * how the variable is read nor whether it can be written). Kept apart from `peers`, which holds the declared
   * definitions, so that a notification replaces this table and leaves `peers` as it is. Every variable in `peers` has
   * an entry; `active` when the server does not say.
   */
  readonly availability: ReadonlyMap<string, ReadonlyMap<string, VariableAvailability>>;
  /** Number of participants and variables beyond the limit that the server did not keep. */
  readonly peers_omitted: number;
  readonly variables_omitted: number;
}

/** One value read, and when it is from. */
export interface VariableReading {
  value: VariableValue;
  /** Virtual time of the step that read this value (ms). */
  sampleMs: number;
  /** The controller's virtual time when this value arrived (ms; null if unknown). */
  simMs: number | null;
  /**
   * Whether this is the value at the paused time. If true, this value includes the steps that began before simMs (it
   * may be shown as the value at the paused time). If false, it is the last value while running.
   */
  paused: boolean;
  /** The controller's virtual time in nanoseconds from the read that produced this frame (null if unconfirmed). */
  simNs?: bigint | null;
  /** Monotonic time_epoch from the read that produced this frame (null if unconfirmed). */
  timeEpoch?: number | null;
  /** Whether the controller was in pre-step-0 hold when this frame was produced (null if unspecified). */
  holding?: boolean | null;
  /** Virtual time of the step that produced this peer's sample in nanoseconds (null if absent). */
  sampleNs?: bigint | null;
  /** Monotonic sample sequence number for this peer (null if absent). */
  sampleSeq?: bigint | null;
}

/**
 * The last value of each watched variable: `values[peer]?.[name]`. Variables whose value has not arrived yet are
 * absent.
 */
export type WatchValues = Readonly<Record<string, Readonly<Record<string, VariableReading>>>>;

/** One point of the history. */
export interface HistoryPoint {
  sampleMs: number;
  value: VariableValue;
}

/** Options of watch. */
export interface WatchOptions {
  /**
   * Interval at which values are received (ms; default 100). Never shorter than the server's lower limit
   * (watch_period_ms_min of limits, usually 20). If another watch observes the same variable at a shorter interval,
   * values arrive at that interval.
   */
  periodMs?: number;
  /**
   * Number of history points to keep per variable (default 0: none; limit HISTORY_MAX; a non-number or a negative
   * value counts as 0). The oldest are dropped first. Memory is taken as points arrive. The histories of all variables
   * together hold up to HISTORY_TOTAL_MAX points; once that is reached, every history keeps its current size and drops
   * its oldest points (so it holds fewer than requested). When the run changes, the history starts empty.
   */
  history?: number;
}

/** A watch of variables. Call close() when done with it (otherwise values keep arriving). */
export interface VariableWatch {
  /** The last values of the watched variables. A new object every time a value arrives. */
  readonly values: Readable<WatchValues>;
  /** The last value of the variable (undefined if none yet). */
  value(ref: VariableRef): VariableReading | undefined;
  /** History of the variable (oldest first, up to the number in WatchOptions.history). A new array on every call. */
  history(ref: VariableRef): HistoryPoint[];
  /** Stops. If no other watch observes the same variables, the server subscription is dropped too. */
  close(): void;
}

/** The server refused a watch. */
export interface WatchProblem {
  /** `invalid-watch` or `too-many-watches`. */
  code: string;
  /** The server's English text. */
  message: string;
}

/** Per-participant state of a write's result (operation). */
export interface OperationPeer {
  /** sent, queued, disconnected (in progress); applied, late, rejected, cancelled, invalid, busy, unknown (settled). */
  readonly state: string;
  /** Virtual time of the step that applied it (ms). */
  readonly applied_at_ms: number | null;
  /** Applied in a step after the requested time. */
  readonly late: boolean;
  /** Why it went wrong (English text from the ECU or the Control Server). */
  readonly reason: string | null;
  /**
   * How many of this participant's writes took effect, counted from the first (its writes are those
   * of the request for it, in order). null: not known.
   */
  readonly applied_writes: number | null;
  /** Position (from 0) of the write that `reason` is about. null: none, or not known. */
  readonly failed_write: number | null;
}

/** Result of a write (operation). */
export interface OperationView {
  readonly run_id: string;
  /** Operation number (operation in the `api/write` answer). */
  readonly seq: number;
  /**
   * Overall state: sent, queued (in progress). Once settled, the common state if every participant has the same one
   * (applied, late, rejected, cancelled, invalid, busy, unknown), mixed if they differ.
   */
  readonly state: string;
  /** Whether it has settled (will not change any more). */
  readonly done: boolean;
  readonly peers: Readonly<Record<string, OperationPeer>>;
}

/** Options of waiting for a low-level queued write to settle (`client.variables.enqueue().applied(options)`). */
export interface WriteWaitOptions {
  /**
   * Watchdog timeout budget (ms; default WRITE_TIMEOUT_MS). Must be a finite number greater than 0.
   * Suspended while healthy and paused/holding before all target ECUs settle; scaled by slow playback speed and
   * target ECU step period while advancing towards due; bounded across disconnect/non-sync or past due.
   */
  timeoutMs?: number;
  /** Aborts the wait (`WriteError('no-answer', ..., 'aborted', lastKnownOperation)`). */
  signal?: AbortSignalLike | undefined;
}

/** Options of waiting for a high-level queued write to settle (`queued.applied(options)`). */
export interface WriteAppliedWaitOptions extends WriteWaitOptions {
  /**
   * On high-level `Front` writes/waits, allow waiting while the run is stationary paused instead of immediately
   * rejecting with `'run-paused'` (still bounded by real-time `timeoutMs` and WS disconnect).
   */
  allowPausedWait?: boolean;
}

/**
 * Stages 1+2 result of `client.variables.enqueue`: the server accepted the write and every target ECU has queued it
 * (or settled as `applied`). Call `applied()` for stages 3+4 (waiting for all target ECUs to apply it).
 */
export interface QueuedOperation {
  readonly run_id: string;
  readonly seq: number;
  applied(options?: WriteWaitOptions): Promise<OperationView>;
}

/** Internal flag for clients which will advance time after confirming queue admission. */
export const REQUIRE_ALL_QUEUED = Symbol.for('vehicle-sil.require-all-queued');

/** Options of a write. */
export interface WriteOptions {
  [REQUIRE_ALL_QUEUED]?: true;
  /** Optional server instance identifier to reject stale writes across server restarts. */
  instance?: string;
  /** Virtual time at which to apply it (ms). Omitted: the next step. */
  atMs?: number;
  /** If the requested time cannot be met: reject (default; not applied) or apply (applied in the next step). */
  late?: 'reject' | 'apply';
  /**
   * Watchdog timeout budget for waiting on the applied result (ms; default WRITE_TIMEOUT_MS). Must be a finite number
   * greater than 0. Values longer than about 24.8 days (2^31-1 ms) are capped there.
   */
  timeoutMs?: number;
  /**
   * Forwarded to the HTTP transport (`HttpRequest.keepalive` -> `fetch(..., { keepalive })`). Set `true` for a
   * release write sent from a browser `pagehide` handler so the request can finish as the page unloads.
   */
  keepalive?: boolean;
  /** Aborts the write or wait (`WriteError`). */
  signal?: AbortSignalLike | undefined;
}

/**
 * A write that went wrong.
 * - refused: the server did not accept it (wrong type or range, unknown variable, no run and so on; code names the
 *   error). It was not sent, so you may fix it and send it again.
 * - failed: accepted but not applied (code names the settled state; operation has the state and reason per participant).
 * - no-answer: unknown whether it was applied. The result did not come within the timeout (operation has the last
 *   known state), there was no HTTP answer, the server failed midway (500), the ECUs did not queue it in time
 *   (code `write-timeout`) or the connection broke midway (`write-failed`), the wait was aborted (`aborted`), the run
 *   changed before the answer, the write settled while reconnecting and its result was lost (not in the summary's list
 *   and older than the boundary operations_from_seq), or the server could not keep all unsettled operations and stopped
 *   following it. **Sending it again as is may write twice**: check operations and the value first.
 * - closed: the client was closed (unknown whether it was applied).
 */
export class WriteError extends Error {
  constructor(
    readonly kind: 'refused' | 'failed' | 'no-answer' | 'closed',
    message: string,
    /**
     * Name of the error (for refused: `unknown-variable`, `not-writable`, `invalid-field`, `unknown-field`,
     * `invalid-argument`, `aborted` and so on; for failed: `invalid`, `busy`, `late`, `rejected`, `cancelled`,
     * `unknown`, `mixed`; for no-answer: `write-timeout`, `write-failed`, `aborted`, or null).
     */
    readonly code: string | null = null,
    /** The operation (once its number is known). */
    readonly operation: OperationView | null = null,
  ) {
    super(message);
    this.name = 'WriteError';
  }
}

/** Read side and writes of variables (GuiClient.variables). */
export interface ClientVariables {
  /** List and state of the variables. */
  readonly state: Readable<VariablesState>;
  /**
   * Recent operations (results of writes; oldest first, up to OPERATIONS_KEPT; includes other clients' writes, not a
   * scenario's own writes).
   */
  readonly operations: Readable<readonly OperationView[]>;
  /**
   * The server refused a watch (`invalid-watch`, `too-many-watches`; null if not). Values of the refused subscription
   * do not arrive. Back to null once the watches are recreated or reduced and the subscriptions are sent again. The
   * library keeps its subscriptions within the server's limits, so this normally does not happen (it can with a server
   * that has different limits).
   */
  readonly watchProblem: Readable<WatchProblem | null>;
  /**
   * Starts receiving values of variables. `'all'` means every variable. However many watches observe the same variable,
   * the server gets one subscription per variable. Subscribes again automatically after a reconnect. Continues when the
   * run changes (values of the new run arrive).
   */
  watch(variables: readonly VariableRef[] | 'all', options?: WatchOptions): VariableWatch;
  /**
   * Sends a write and resolves with `QueuedOperation` once the server accepted it and every target ECU has queued it
   * (stages 1+2). Rejects immediately with `WriteError` if refused, unanswered, or already terminally failed.
   */
  enqueue(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
  ): Promise<QueuedOperation>;
  /**
   * Writes variables: `write({Engine: {'engine.throttle': 50}})`. Sugar for
   * `enqueue(writes, options).then(q => q.applied(...))`: resolves with the operation once applied; rejects with a
   * `WriteError` otherwise. The same write is never resent automatically.
   */
  write(
    writes: Record<string, Record<string, number | boolean | string>>,
    options?: WriteOptions,
  ): Promise<OperationView>;
  /**
   * Binds one variable to one screen widget: exposes the value state (stale, none yet, the value at the paused time and
   * so on), whether it can be written and why not, and the write status as one readable value (state), and writes with
   * write(value). This is all a slider, switch or lamp widget needs. However many places bind the same variable, there
   * is one write per variable and per run (no overlapping sends, the same status everywhere, and the status survives
   * recreating a bind). Call close() when done with it.
   */
  bind(ref: VariableRef, options?: BindOptions): VariableBinding;
}

/** Snapshot of launcher pause/epoch clock captured when a write is accepted (HTTP 200). */
export interface EnqueueClock {
  readonly paused: boolean;
  readonly timeEpoch: number | null;
  readonly holding: boolean;
  readonly pausedAtNs: bigint | null;
}

/** Internal hook letting `FrontVariable` release its in-flight token even when `queued.applied()` is never called. */
export const ON_SETTLED = Symbol('onSettled');
/** Internal hook reading the already-settled outcome (`OperationView | WriteError | null`) synchronously. */
export const GET_SETTLED = Symbol('getSettled');
/** Internal hook reading the latest known `OperationView` (or minimal `{ session, seq }` fallback) synchronously. */
export const GET_LAST_OPERATION = Symbol('getLastOperation');
/** Internal hook exposing the launcher clock snapshot captured at HTTP 200 acceptance. */
export const ENQUEUE_CLOCK = Symbol('enqueueClock');
/** Internal hook exposing the write's requested `atMs` (or `null` for immediate writes). */
export const REQUESTED_AT_MS = Symbol('requestedAtMs');
/** Internal hook exposing the write's default wait timeout (ms). */
export const DEFAULT_TIMEOUT_MS = Symbol('defaultTimeoutMs');

export interface InternalQueuedOperation extends QueuedOperation {
  [ON_SETTLED]?(listener: (outcome: OperationView | WriteError) => void): () => void;
  [GET_SETTLED]?(): OperationView | WriteError | null;
  [GET_LAST_OPERATION]?(): OperationView;
  readonly [ENQUEUE_CLOCK]?: EnqueueClock | null;
  readonly [REQUESTED_AT_MS]?: number | null;
  readonly [DEFAULT_TIMEOUT_MS]?: number;
}

/** Internal hook exposing `VariablesFeed.runEpoch()` across server restarts with the same `run_id`. */
export const RUN_EPOCH = Symbol('runEpoch');

export interface InternalClientVariables extends ClientVariables {
  [RUN_EPOCH]?(): number;
}

/** Clock and link signals driving the four-mode write watchdog and generation-L correlation. */
export interface WriteClockSource {
  readonly connection: Readable<ConnectionState>;
  readonly epoch?: Readable<number>;
  readonly ready: Readable<boolean>;
  readonly rejected: Readable<boolean>;
  readonly incompatible: Readable<string | null>;
  readonly session: Readable<SessionView | null>;
}

/** What VariablesFeed asks of the connection. */
export interface VariablesLink {
  /** Sends if connected (does nothing otherwise; resume() sends what is needed on connect). */
  send(message: unknown): unknown;
  onBatch(listener: (batch: readonly unknown[], current?: () => boolean) => void): () => void;
}

/** Default time to wait for the result of a write (ms). */
export const WRITE_TIMEOUT_MS = 10_000;
/** Limit on the number of history points (per variable). */
export const HISTORY_MAX = 100_000;
/**
 * Limit on the memory taken for histories, for all variables together (in points; one point is 17 bytes). Once it is
 * reached, no variable's history grows further; each keeps its current size and drops its oldest points (so fewer
 * points than requested remain).
 */
export const HISTORY_TOTAL_MAX = 2_000_000;
/** Longest delay setTimeout accepts (ms). A longer value fires immediately. */
export const TIMER_MAX_MS = 2 ** 31 - 1;
/** Number of recent operations kept. */
export const OPERATIONS_KEPT = 64;
/** Default watch interval (ms). */
export const WATCH_PERIOD_MS = 100;
/**
 * Intervals of the server subscriptions (ms). A requested interval is rounded to the longest of these that is not
 * longer (never slower than requested). There is one subscription per interval, so there are at most this many
 * subscriptions (the server's limit is 16 per connection).
 */
export const WATCH_PERIODS_MS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 60_000] as const;
/** Shortest supported watch period (ms). */
export const WATCH_PERIOD_MS_MIN = WATCH_PERIODS_MS[0];
/** Longest supported watch period (ms). */
export const WATCH_PERIOD_MS_MAX = WATCH_PERIODS_MS[WATCH_PERIODS_MS.length - 1];

export const NO_VARIABLES: VariablesState = {
  run_id: null,
  status: 'unknown',
  reason: null,
  peers: [],
  availability: new Map(),
  peers_omitted: 0,
  variables_omitted: 0,
};

/** Turns a variable's name into one string (neither participant names nor variable names contain NUL). */
export const keyOf = (peer: string, name: string): string => `${peer}\u0000${name}`;

export type Fields = Record<string, unknown>;

export const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const text = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;

export const numberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export const runIdOf = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;
