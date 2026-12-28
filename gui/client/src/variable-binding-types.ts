import type { ConnectionState } from './connection';
import type { AbortSignalLike, ActionError, VariableView } from './front-types';
import type { VariableAvailability } from './protocol';
import type { RunTarget } from './session';
import type { Reason, SessionView } from './session-state';
import type { ErrorSink, Readable } from './values';
import type {
  ValueCondition,
  WriteBlock,
  WriteOutcomePhase,
  WriteStatus,
  WriteValue,
} from './variable-state';
import type {
  HistoryPoint,
  InternalQueuedOperation,
  OperationView,
  QueuedOperation,
  VariableInfo,
  VariableReading,
  VariableRef,
  VariableWatch,
  VariablesState,
  WatchOptions,
  WriteOptions,
  WriteTargetRef,
} from './variables';

/** Well-known symbol keys shared across `index` and `elements` bundles without adding public exports. */
export const WRITE_INITIATOR_SYMBOL = Symbol.for('vehicle-sil.gui-client.write-initiator');
export const WRITE_VIEW_META_SYMBOL = Symbol.for('vehicle-sil.gui-client.write-view-meta');
export const WRITE_STATUS_META_SYMBOL = Symbol.for('vehicle-sil.gui-client.write-status-meta');
export const BIND_RANGE_INTERNAL_SYMBOL = Symbol.for('vehicle-sil.gui-client.bind-range-internal');
export const FRONT_ELEMENT_WRITE_SYMBOL = Symbol.for('vehicle-sil.gui-client.front-element-write');
export const QUEUED_ON_SETTLED_SYMBOL = Symbol.for('vehicle-sil.gui-client.queued-on-settled');

/** Internal initiator tag passed non-enumerably on write options by custom elements. */
export type WriteInitiatorTag =
  symbol | { readonly element: symbol; readonly callId?: symbol | undefined };

/** One coordinator-authored write lifecycle transition recorded per variable entry. */
export interface WriteTransitionRecord {
  readonly transitionSeq: number;
  readonly kind: 'queued' | 'applied' | 'not-applied' | 'unknown';
  readonly initiator: symbol | null;
  readonly callId: symbol | null;
  readonly run_id: string;
  readonly seq: number | null;
  readonly peer: string;
  readonly name: string;
  readonly value: WriteValue;
  readonly at_ms: number | null;
  readonly late: boolean;
  readonly code: string | null;
  readonly message: string | null;
  readonly operation: OperationView | null;
  readonly error: ActionError | null;
}

/** Non-enumerable metadata attached to `WriteStatus` objects created by `VariableBinder`. */
export interface WriteStatusMeta {
  readonly transitionSeq: number;
  readonly run_id: string | null;
  readonly late: boolean;
  readonly operation: OperationView | null;
  readonly initiator: symbol | null;
  /**
   * Present only when an old-generation-pinned write was first dispatched after a peer restart
   * and displayed its `not-applied` diagnostic on the current generation's empty view. Holds the
   * exact `Reason` object written to `entry.problem` so a newer consecutive old-pin diagnostic can
   * replace it without overwriting a same-shape current-generation diagnostic or a separately
   * updated `entry.problem`.
   */
  readonly supersededDiagnosticProblem?: Reason | null;
}

/** Non-enumerable metadata attached to `VariableView` snapshots built from `VariableBinder`. */
export interface VariableViewWriteMeta {
  readonly run_id: string | null;
  readonly transitionSeq: number;
  readonly transitions: readonly WriteTransitionRecord[];
  readonly reject?: (message: string, initiator?: symbol | null, value?: WriteValue) => void;
  readonly clearInvalid?: () => void;
}

export const EMPTY_WRITE_TRANSITIONS: readonly WriteTransitionRecord[] = Object.freeze([]);
export const MAX_ENTRY_TRANSITIONS = 64;

/** Extracts internal initiator attribution from an options object without exposing enumerable keys. */
export function extractWriteInitiator(options: unknown): {
  readonly initiator: symbol | null;
  readonly callId: symbol | null;
} {
  if (typeof options !== 'object' || options === null) {
    return { initiator: null, callId: null };
  }
  const raw = (options as Record<symbol, unknown>)[WRITE_INITIATOR_SYMBOL];
  if (typeof raw === 'symbol') {
    return { initiator: raw, callId: null };
  }
  if (typeof raw === 'object' && raw !== null) {
    const tag = raw as { element?: unknown; callId?: unknown };
    return {
      initiator: typeof tag.element === 'symbol' ? tag.element : null,
      callId: typeof tag.callId === 'symbol' ? tag.callId : null,
    };
  }
  return { initiator: null, callId: null };
}

/** Copies non-enumerable `WRITE_INITIATOR_SYMBOL` from `source` onto `dest` when present. */
export function preserveWriteInitiator<T extends object>(source: unknown, dest: T): T {
  if (typeof source === 'object' && source !== null) {
    const raw = (source as Record<symbol, unknown>)[WRITE_INITIATOR_SYMBOL];
    if (raw !== undefined) {
      Object.defineProperty(dest, WRITE_INITIATOR_SYMBOL, {
        value: raw,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }
  }
  return dest;
}

/** Attaches non-enumerable `WriteStatusMeta` without changing `Object.keys` or structural equality. */
export function attachWriteStatusMeta<T extends WriteStatus>(status: T, meta: WriteStatusMeta): T {
  Object.defineProperty(status, WRITE_STATUS_META_SYMBOL, {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return status;
}

/** Reads non-enumerable coordinator write metadata from a `WriteStatus`, or `null` if absent. */
export function readWriteStatusMeta(
  status: WriteStatus | null | undefined,
): WriteStatusMeta | null {
  if (!status || typeof status !== 'object') return null;
  const raw = (status as unknown as Record<symbol, unknown>)[WRITE_STATUS_META_SYMBOL];
  return typeof raw === 'object' && raw !== null ? (raw as WriteStatusMeta) : null;
}

/** Attaches non-enumerable `VariableViewWriteMeta` without changing public `VariableView` keys. */
export function attachVariableViewMeta(
  view: VariableView,
  meta: VariableViewWriteMeta,
): VariableView {
  Object.defineProperty(view, WRITE_VIEW_META_SYMBOL, {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return view;
}

/** Reads non-enumerable coordinator write metadata from a `VariableView`, or `null` if absent. */
export function readVariableViewMeta(
  view: VariableView | null | undefined,
): VariableViewWriteMeta | null {
  if (!view || typeof view !== 'object') return null;
  const raw = (view as unknown as Record<symbol, unknown>)[WRITE_VIEW_META_SYMBOL];
  return typeof raw === 'object' && raw !== null ? (raw as VariableViewWriteMeta) : null;
}

/** Options of client.variables.bind. */
export interface BindOptions {
  /** Interval at which values are received (ms; default WATCH_PERIOD_MS). */
  periodMs?: number;
  /** Number of history points to keep (for graphs; default 0). */
  history?: number;
  /** Do not allow writes to a variable without a range (min and max) (sliders). Meanwhile block is `no-range`. */
  needsRange?: boolean;
  /**
   * Do not allow writes while there is no value (read or sent) (widgets that move from the value: sliders). Meanwhile
   * block is `no-value`.
   */
  needsValue?: boolean;
  /**
   * Whether to receive values from the start (default true). If false, nothing is watched until setVisible(true) is
   * called (so that only widgets visible on the screen receive values).
   */
  visible?: boolean;
}

/** Current state of one variable (the value of VariableBinding.state). */
export interface BoundVariable {
  /** Which variable. */
  readonly ref: VariableRef;
  /** Definition of the variable (undefined if it is not in the current run). */
  readonly info: VariableInfo | undefined;
  /** The last value (undefined if none yet, or if values are not received (visible is false)). */
  readonly reading: VariableReading | undefined;
  /**
   * Whether the ECU uses the variable now (`unknown` if the variable is not in the current run). Information only: it
   * does not enter condition or block, and a disconnection does not change it.
   */
  readonly availability: VariableAvailability;
  /** State of the value (stale, none yet, the value at the paused time and so on). */
  readonly condition: ValueCondition;
  /** Why the variable cannot be written now (null if it can). */
  readonly block: WriteBlock | null;
  /**
   * When block is `launcher`: the launcher's reason, as it wrote it in `allowed.write` of its `state` (`code`, such as
   * `scenario-running`, and one English sentence). null otherwise.
   */
  readonly launcherReason: Reason | null;
  /**
   * Status of the last write to this variable (in the current run). Every bind of the same variable sees the same
   * status.
   */
  readonly writeStatus: WriteStatus;
  /**
   * The value sent whose result has not arrived yet (null if none). If set, a widget shows it instead of the value
   * read (so a switch that was clicked does not appear to flip back while the result is pending). Cleared when the run
   * changes.
   */
  readonly pending: WriteValue | null;
}

/**
 * Binding to one variable. Call close() when done with it.
 */
export interface VariableBinding {
  /** Which variable. */
  readonly ref: VariableRef;
  /**
   * The current state. get() always builds it from the current state (it does not depend on the order of subscribers).
   */
  readonly state: Readable<BoundVariable>;
  /**
   * History (oldest first; only when BindOptions.history asks for it and values are being received; empty otherwise). A
   * new array on every call.
   */
  history(): HistoryPoint[];
  /**
   * Writes. Does nothing when the variable cannot be written (block of state). If the server has not received the
   * previous write yet, the value is held instead of sent, and once the server receives it only the last value is sent
   * (so dragging a slider or repeating a key does not pile up writes; at that point it checks again that the run is the
   * same and the variable can still be written, and if not, nothing is sent and writeStatus is `dropped`). A write
   * whose result never came is not resent. The result appears in writeStatus of state (no Promise is returned).
   */
  write(value: WriteValue): void;
  /**
   * Shows an error the widget found before sending (not a number, out of range and so on) as the write status
   * (`invalid`). Leaves alone the write being sent, the write waiting for its result and the next value held.
   */
  reject(message: string): void;
  /**
   * Clears a client-side `invalid` write status back to `idle`. Does nothing for any other status
   * (`sending`, `queued`, `applied`, `refused`, `failed`, `dropped`, `no-answer`, `closed`) and
   * leaves in-flight writes and pending values alone.
   */
  clearInvalid(): void;
  /**
   * Whether to receive values (widgets that watch only while visible call it whenever they show or hide). While false,
   * reading is undefined.
   */
  setVisible(visible: boolean): void;
  /** Stops (cleans up the watch and the subscriptions). write, reject and setVisible do nothing afterwards. */
  close(): void;
}

/** Text used when a held value was not sent (dropped of WriteStatus). */
export const DROPPED_MESSAGE =
  'the value kept back was not sent: the variable cannot be written any more ' +
  '(the run ended or another one started, the ECU is not connected, or the launcher does not take writes now). ' +
  'Check the value and write it again';

export const COMPOUND_BLOCK_MESSAGE =
  'a step-and-read operation is in progress: wait until it finishes before writing';

/** What bind reads (the client's state). */
export interface BindingSources {
  readonly variables: {
    readonly state: Readable<VariablesState>;
    watch(variables: readonly VariableRef[], options?: WatchOptions): VariableWatch;
    enqueue(
      writes: Record<string, Record<string, number | boolean | string>>,
      options?: WriteOptions,
    ): Promise<QueuedOperation>;
    enqueueWithSyncHook?(
      writes: Record<string, Record<string, number | boolean | string>>,
      options?: WriteOptions,
      onQueuedSync?: (seq: number, queued: InternalQueuedOperation) => void,
      httpTimeoutMs?: number,
    ): Promise<InternalQueuedOperation>;
    isStale(ref: VariableRef): boolean;
    runEpoch(): number;
    defaultWatchPeriodMs?(): number;
    peerIncarnation?(peer: string): string | undefined;
  };
  readonly connectionState?: Readable<ConnectionState>;
  readonly ready: Readable<boolean>;
  readonly rejected?: Readable<boolean>;
  readonly incompatible?: Readable<string | null>;
  readonly connectionEpoch: () => number;
  readonly subscribeConnectionEpoch?: (listener: () => void) => () => void;
  readonly session: Readable<SessionView | null>;
  readonly currentTarget?: () => RunTarget | null;
  readonly onError: ErrorSink;
}

/** Options for explicit Promise-returning writes routed through `VariableBinder.enqueueExplicit`. */
export interface BinderEnqueueOptions {
  readonly pinnedTarget: RunTarget | null;
  readonly writeOptions?: WriteOptions;
  /** Optional monotonic deadline (`Date.now()` ms) checked in the final pre-transport gate and forwarded to HTTP. */
  readonly deadline?: number;
  readonly signal?: AbortSignalLike;
  /** Caller-provided synchronous gate check (`closed`, `rejected`, `incompatible`, `offline`, etc.). */
  readonly checkGate: () => ActionError | null;
  /** Converts transport/settlement errors to `ActionError` for `VariableView.problem`. */
  readonly toActionError?: (error: unknown) => ActionError;
  /** When true (e.g. `createMomentary`), participates in admission/serialization/gating without mutating `VariableView.problem`/`write_status`. */
  readonly silentView?: boolean;
  /** Internal element initiator token for deduplicating DOM write lifecycle events across sibling widgets. */
  readonly initiator?: symbol | null;
  /** Internal per-call token so initiating elements avoid duplicate error events on pre-send rejections. */
  readonly callId?: symbol | null;
  /** Internal callback invoked synchronously when `VariableBinder` assigns this admission's monotonic owner ID. */
  readonly onOwnerAssigned?: (ownerId: number) => void;
}

/** Options for single-slot fire-and-coalesce writes (`FrontVariable.writeLatest` / `VariableBinder.writeLatest`). */
export interface BinderWriteLatestOptions {
  readonly target?: RunTarget | null;
  readonly peerTarget?: WriteTargetRef;
  readonly atMs?: number;
  readonly late?: 'reject' | 'apply';
  readonly signal?: AbortSignalLike;
  readonly initiator?: symbol | null;
  readonly callId?: symbol | null;
}

export interface WriteOwner {
  readonly ownerId: number;
  readonly kind: 'latest' | 'explicit';
  readonly keys: readonly string[];
  readonly session: string;
  readonly runEpoch: number;
  readonly value?: WriteValue;
  readonly valuesByKey?: ReadonlyMap<string, WriteValue>;
  readonly peerIncarnation?: string;
  readonly targets?: Readonly<Record<string, WriteTargetRef>>;
  readonly silentView?: boolean;
  readonly initiator?: symbol | null;
  readonly callId?: symbol | null;
}

export interface PendingLatestSlot {
  readonly entrySeq: number;
  readonly value: WriteValue;
  readonly target: RunTarget | null;
  readonly peerTarget: WriteTargetRef;
  readonly atMs: number | undefined;
  readonly late: 'reject' | 'apply' | undefined;
  readonly signal: AbortSignalLike | undefined;
  readonly initiator: symbol | null;
  readonly callId: symbol | null;
  onAbort: (() => void) | null;
}

export interface ExplicitAdmission {
  readonly ownerId: number;
  readonly keys: readonly string[];
  readonly refsByKey: ReadonlyMap<string, VariableRef>;
  readonly valuesByKey: ReadonlyMap<string, WriteValue>;
  readonly grouped: Record<string, Record<string, WriteValue>>;
  /** Exact per-peer target bindings captured at operation-creation time (never rebound before POST). */
  readonly targets: Readonly<Record<string, WriteTargetRef>>;
  /** Exact wire key order per peer (`Object.keys(grouped[peer])`), matching JSON serialization order. */
  readonly wirePeerKeys: ReadonlyMap<string, readonly string[]>;
  readonly session: string;
  readonly runEpoch: number;
  readonly pinnedTarget: RunTarget | null;
  readonly writeOptions: WriteOptions | undefined;
  readonly deadline: number | undefined;
  readonly signal: AbortSignalLike | undefined;
  readonly checkGate: () => ActionError | null;
  readonly toActionError: ((error: unknown) => ActionError) | undefined;
  readonly silentView: boolean;
  readonly initiator: symbol | null;
  readonly callId: symbol | null;
  readonly resolve: (queued: InternalQueuedOperation) => void;
  readonly reject: (error: unknown) => void;
  onAbort: (() => void) | null;
  cancelWaitTimer: (() => void) | undefined;
  state: 'waiting' | 'sending' | 'done';
}

export interface UnsettledOwner {
  readonly value: WriteValue;
  readonly peerIncarnation: string;
}

export interface SettledViewSnapshot {
  readonly ownerId: number;
  readonly status: WriteStatus;
  readonly phase: WriteOutcomePhase;
  readonly clearProblem: boolean;
  readonly problem: Reason | null;
  readonly incarnation: string | null;
}

export interface EntrySnapshot {
  readonly entry: Entry;
  readonly status: WriteStatus;
  readonly statusIncarnation: string | null;
  readonly phase: WriteOutcomePhase;
  readonly invalidInfo: VariableInfo | undefined;
  readonly shownOwnerId: number | null;
  readonly problem: Reason | null;
  readonly problemIncarnation: string | null;
}

export interface Entry {
  readonly session: string;
  readonly epoch: number;
  readonly key: string;
  readonly ref: VariableRef;
  status: WriteStatus;
  /** Peer launch incarnation owning `status` and `phase` (`null` when unpinned/idle). */
  statusIncarnation: string | null;
  /** Lossless per-variable write phase (`idle`, `sending`, `queued`, `applied`, `not-applied`, `unknown`). */
  phase: WriteOutcomePhase;
  /** Variable schema snapshot when `status` became `invalid`, used to clear stale errors on schema changes. */
  invalidInfo: VariableInfo | undefined;
  pending: WriteValue | null;
  /** Peer launch incarnation owning `pending` (`null` when unpinned/empty). */
  pendingIncarnation: string | null;
  sendingOwner: WriteOwner | null;
  pendingLatest: PendingLatestSlot | null;
  waitQueue: ExplicitAdmission[];
  unsettledOwners: Map<number, UnsettledOwner>;
  lastOwnerId: number;
  shownOwnerId: number | null;
  problem: Reason | null;
  /** Peer launch incarnation owning `problem` (`null` when unpinned/empty). */
  problemIncarnation: string | null;
  settledBehind: SettledViewSnapshot | null;
  transitionSeq: number;
  transitions: WriteTransitionRecord[];
}

export const keyOf = (ref: VariableRef): string => `${ref.peer}\u0000${ref.name}`;

export function detachPendingLatestAbort(slot: PendingLatestSlot | null): void {
  if (!slot || !slot.onAbort || !slot.signal) return;
  try {
    slot.signal.removeEventListener('abort', slot.onAbort);
  } catch {
    // Ignore removeEventListener errors during cleanup.
  }
  slot.onAbort = null;
}
