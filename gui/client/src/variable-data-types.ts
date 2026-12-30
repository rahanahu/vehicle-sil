import type { AbortSignalLike } from './abort-signal';
import type {
  InitialCatalogCode,
  InitialCatalogStatus,
  Open,
  VariableAvailability,
  WriteTargetRef,
} from './protocol-public';

export type { InitialCatalogCode, InitialCatalogStatus, WriteTargetRef };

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
  /** Whether this participant is eligible for Step-0 initial parameters (required controllable ECU). */
  step0_eligible: boolean;
  /** Boot incarnation published by the Control Server (non-empty when connected). */
  incarnation?: string;
  /** Monotonic Control Server connection identifier (`>= 1` when connected). */
  connection_id?: number;
  variables: VariableInfo[];
}

/**
 * State of the variable API. unknown: no run (run_id null), or not heard from the server about this run yet;
 * connecting: connecting to the launcher's Control Server (also while reconnecting after a drop; reason says why);
 * ready: values can be read and written; failed: could not connect (reason says why); ended: the run has ended (the
 * values are the last ones). Any other string (for example `'off'` from an older server) is never treated as ready.
 */
export type VariablesStatus = Open<'unknown' | 'connecting' | 'ready' | 'failed' | 'ended'>;

/** List and state of the variables (of the current run). */
export interface VariablesState {
  /** Which run they belong to (null without a run). */
  readonly run_id: string | null;
  readonly status: VariablesStatus;
  /** Why the API is unavailable or cannot connect (the server's English text). null if none. */
  readonly reason: string | null;
  /** Authoritative initial-catalog proof status for fresh run starts. */
  readonly initial: InitialCatalogStatus;
  readonly peers: VariablePeer[];
  readonly availability: ReadonlyMap<string, ReadonlyMap<string, VariableAvailability>>;
  readonly peers_omitted: number;
  readonly variables_omitted: number;
}

/** One value read, and when it is from. */
export interface VariableReading {
  /** Hub connection ID that produced this sample (`0` / `null` when absent or disconnected). */
  readonly sampleConnection?: number | null;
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
