import type { VariableAvailability } from './protocol';
import { Reason, SessionView, isHolding, launcherAnswer } from './session-state';
import { ErrorSink, Readable, Writable, callEach } from './values';
import {
  ValueCondition,
  WriteBlock,
  WriteStatus,
  WriteValue,
  hasRange,
  pauseStopPointOf,
  sameCondition,
  sameEditableSchema,
  valueCondition,
  writeBlock,
} from './variable-state';
import {
  HistoryPoint,
  OperationView,
  VariableInfo,
  VariableReading,
  VariableRef,
  VariableWatch,
  VariablesState,
  WatchOptions,
  WriteError,
} from './variables';

// Binding of one variable to one screen widget (client.variables.bind). Combines the value state, whether the variable
// can be written and why not, and the write status into one readable value, and keeps one write status per variable
// and per run. No framework needed.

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
 *
 * ```js
 * const throttle = client.variables.bind({ peer: 'Engine', name: 'engine.throttle' }, { needsRange: true });
 * throttle.state.subscribe(({ reading, pending, block }) => {
 *   slider.disabled = block !== null;
 *   slider.value = pending ?? reading?.value ?? 0;
 * });
 * slider.onchange = () => throttle.write(Number(slider.value));
 * ```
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

/** What bind reads (the client's state). */
export interface BindingSources {
  readonly variables: {
    readonly state: Readable<VariablesState>;
    watch(variables: readonly VariableRef[], options?: WatchOptions): VariableWatch;
    enqueueForBinder(
      writes: Record<string, Record<string, number | boolean | string>>,
      onQueued: (seq: number) => void,
    ): Promise<OperationView>;
    isStale(ref: VariableRef): boolean;
    runEpoch(): number;
  };
  readonly ready: Readable<boolean>;
  readonly connectionEpoch: () => number;
  readonly session: Readable<SessionView | null>;
  readonly onError: ErrorSink;
}

/** One write sent (writes are compared by object identity). */
interface Sent {
  readonly value: WriteValue;
}

/**
 * Write status of one variable in one run. A write goes from sent (sending) to received (waiting for the result) to
 * settled. A write refused before it is received is settled at that point.
 *
 * - `sending`: the write the server has not received yet (at most one). While it exists, the next value is held in
 *   `queued` instead of sent. Cleared only when that write is accepted or settles.
 * - `last`: the last write sent, while it has not settled. Owner of `pending` (the "value sent" a widget shows).
 *   Cleared only when that write settles (sending a new one replaces it).
 * - `shown`: the write that `status` (the status field) follows. Replaced when a new value is sent or held; an error
 *   before sending (reject) and "not sent" (dropped) set it to null (no write followed) and show their own text. The
 *   acceptance and settling of a write that is not followed do not change the status field.
 *
 * An error before sending changes only `shown` and `status`; it leaves `sending`, `queued`, `last` and `pending`
 * alone.
 */
interface Entry {
  session: string;
  epoch: number;
  key: string;
  ref: VariableRef;
  status: WriteStatus;
  /** Variable schema snapshot when `status` became `invalid`, used to clear stale errors on schema changes. */
  invalidInfo: VariableInfo | undefined;
  pending: WriteValue | null;
  sending: Sent | null;
  queued: { value: WriteValue } | null;
  last: Sent | null;
  shown: Sent | null;
}

const keyOf = (ref: VariableRef) => `${ref.peer}\u0000${ref.name}`;

const IDLE: WriteStatus = { kind: 'idle' };

/**
 * The inside of bind: lookup of variable definitions, and write statuses. One per client. Binding the same variable in
 * several places never makes writes overlap, and recreating a bind does not lose the in-flight or failure status.
 * Statuses are per run and start empty when the run changes (a previous run's "applied" or "value sent" is never
 * shown for a new run).
 */
export class VariableBinder {
  private entries = new Map<string, Entry>();
  private entriesKey: string | null = null;
  /** Per variable, the functions to call when the write status changes (the binds listen). */
  private readonly listeners = new Map<string, Set<() => void>>();
  /** Lookup table of the list (rebuilt when peers change). */
  private tableOf: VariablesState['peers'] | null = null;
  private table = new Map<string, Map<string, VariableInfo>>();
  private connectedPeers = new Set<string>();
  private readonly stops: (() => void)[] = [];

  constructor(readonly sources: BindingSources) {
    const reconcile = () => this.reconcileInvalid();
    this.stops.push(
      sources.variables.state.subscribe(reconcile),
      sources.ready.subscribe(reconcile),
      sources.session.subscribe(reconcile),
    );
  }

  /** Stops the binder's internal subscriptions (called when the client closes). */
  dispose(): void {
    for (const stop of this.stops) stop();
    this.stops.length = 0;
  }

  /** Binds to a variable (ClientVariables.bind). */
  bind(ref: VariableRef, options: BindOptions = {}): VariableBinding {
    return new Binding(this, { peer: ref.peer, name: ref.name }, options);
  }

  private lookUp(): void {
    const peers = this.sources.variables.state.get().peers;
    if (peers === this.tableOf) return;
    this.tableOf = peers;
    this.table = new Map();
    this.connectedPeers = new Set();
    for (const peer of peers) {
      this.table.set(peer.name, new Map(peer.variables.map((v) => [v.name, v])));
      if (peer.connected) this.connectedPeers.add(peer.name);
    }
  }

  /** Definition of the variable (undefined if it is not in the current run). */
  find(ref: VariableRef): VariableInfo | undefined {
    this.lookUp();
    return this.table.get(ref.peer)?.get(ref.name);
  }

  /** Whether that participant is connected to the Control Server now. */
  peerConnected(peer: string): boolean {
    this.lookUp();
    return this.connectedPeers.has(peer);
  }

  /** Whether the connection between the client and the GUI server is open and synced. */
  connected(): boolean {
    return this.sources.ready.get();
  }

  /**
   * Why the variable cannot be written now (null if it can). Only the widget-independent reasons (Binding adds range
   * and value).
   */
  block(ref: VariableRef): WriteBlock | null {
    return writeBlock({
      info: this.find(ref),
      status: this.sources.variables.state.get().status,
      connected: this.connected(),
      beforeStart: isHolding(this.sources.session.get()),
      peerConnected: this.peerConnected(ref.peer),
      launcherRefuses: this.launcherReason() !== null,
    });
  }

  /**
   * Why the launcher does not take a write now (launcherAnswer of its last `state`; `unsupported` until a `state` says).
   * The client keeps no rule of its own about it.
   */
  launcherReason(): Reason | null {
    return launcherAnswer(this.sources.session.get()?.launcherState ?? null, 'write').reason;
  }

  /** Status of the last write to that variable in the current run. */
  status(ref: VariableRef): WriteStatus {
    return this.existingEntry(ref)?.status ?? IDLE;
  }

  /** The value sent whose result has not arrived yet (null if none). */
  pending(ref: VariableRef): WriteValue | null {
    return this.existingEntry(ref)?.pending ?? null;
  }

  /** Called when the write status of that variable changes. Call the returned function to stop. */
  onChange(ref: VariableRef, listener: () => void): () => void {
    const key = keyOf(ref);
    const set = this.listeners.get(key) ?? new Set<() => void>();
    this.listeners.set(key, set);
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(key) === set) this.listeners.delete(key);
    };
  }

  private changed(entry: Entry): void {
    const set = this.listeners.get(entry.key);
    if (set) callEach(set, [], this.sources.onError);
  }

  /**
   * Writes. Does nothing when the variable cannot be written. If the server has not received the previous write yet,
   * the value is held instead of sent, and once the server receives it only the last value is sent (at that point it
   * checks again that the run is the same and the variable can still be written). A write whose result never came is
   * not resent.
   */
  write(ref: VariableRef, value: WriteValue): void {
    if (this.block(ref) !== null) return;
    const entry = this.entry(ref);
    if (!entry) return;
    if (entry.sending) {
      // The status field follows the write being sent (if it is refused, the held value is not sent either, so show
      // why)
      entry.queued = { value };
      entry.shown = entry.sending;
      entry.status = { kind: 'sending' };
      entry.invalidInfo = undefined;
      entry.pending = value;
      this.changed(entry);
      return;
    }
    this.send(entry, value);
  }

  /**
   * Shows an error the widget found before sending (not a number, out of range and so on) as the write status. Leaves
   * alone the write being sent, the write waiting for its result and the next value held (the result of a write
   * already sent no longer appears in the status field, but the value-sent display is cleared when it settles; if the
   * held value is sent later, the status field follows that write). Ignored when the variable is write-blocked, and
   * automatically cleared back to `idle` if the variable later becomes write-blocked or its editable schema changes.
   */
  reject(ref: VariableRef, message: string): void {
    if (this.block(ref) !== null) return;
    const entry = this.entry(ref);
    if (!entry) return;
    entry.shown = null;
    entry.status = { kind: 'invalid', message };
    entry.invalidInfo = this.find(ref);
    this.changed(entry);
  }

  /**
   * Clears a client-side `invalid` status back to `idle`. Never clears server/transport errors or
   * in-flight write tracking (`sending`, `queued`, `last`, `pending`).
   */
  clearInvalid(ref: VariableRef): void {
    const entry = this.existingEntry(ref);
    if (!entry || entry.status.kind !== 'invalid') return;
    entry.status = IDLE;
    entry.invalidInfo = undefined;
    this.pruneIfIdle(entry);
    this.changed(entry);
  }

  private syncEntries(): string | null {
    const session = this.sources.variables.state.get().session;
    const epoch = this.sources.variables.runEpoch();
    const entryKey = session === null ? null : `${epoch}:${session}`;
    if (entryKey !== this.entriesKey) {
      this.entries = new Map();
      this.entriesKey = entryKey;
    }
    return session;
  }

  /**
   * Clears any client-side `invalid` status whose variable is now write-blocked (shared
   * variable-wide block, excluding widget-local `no-range`/`no-value`) or whose editable schema
   * changed since `reject()` ran, even when no `Binding` is currently mounted for that variable.
   */
  private reconcileInvalid(): void {
    if (this.syncEntries() === null || this.entries.size === 0) return;
    const cleared: Entry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.status.kind !== 'invalid') continue;
      if (
        this.block(entry.ref) !== null ||
        !sameEditableSchema(entry.invalidInfo, this.find(entry.ref))
      ) {
        entry.status = IDLE;
        entry.invalidInfo = undefined;
        this.pruneIfIdle(entry);
        cleared.push(entry);
      }
    }
    for (const entry of cleared) this.changed(entry);
  }

  private existingEntry(ref: VariableRef): Entry | undefined {
    if (this.syncEntries() === null) return undefined;
    return this.entries.get(keyOf(ref));
  }

  private pruneIfIdle(entry: Entry): void {
    if (
      entry.status === IDLE &&
      entry.pending === null &&
      entry.sending === null &&
      entry.queued === null &&
      entry.last === null &&
      entry.shown === null &&
      this.entries.get(entry.key) === entry
    ) {
      this.entries.delete(entry.key);
    }
  }

  /**
   * Status of that variable in the current run (undefined without a run). When the run changes, the previous run's
   * statuses are dropped.
   */
  private entry(ref: VariableRef): Entry | undefined {
    const session = this.syncEntries();
    if (session === null) return undefined;
    const epoch = this.sources.variables.runEpoch();
    const key = keyOf(ref);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        session,
        epoch,
        key,
        ref: { peer: ref.peer, name: ref.name },
        status: IDLE,
        invalidInfo: undefined,
        pending: null,
        sending: null,
        queued: null,
        last: null,
        shown: null,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private send(entry: Entry, value: WriteValue): void {
    const epoch = this.sources.connectionEpoch();
    const mine: Sent = { value };
    const { peer, name } = entry.ref;
    entry.sending = mine;
    entry.last = mine;
    entry.shown = mine;
    entry.status = { kind: 'sending' };
    entry.invalidInfo = undefined;
    entry.pending = value;
    /** The server received it: send the held next value, if any. */
    const accepted = (seq: number | null) => {
      if (entry.sending !== mine) return;
      entry.sending = null;
      const next = entry.queued;
      entry.queued = null;
      if (!next) {
        if (entry.shown === mine && seq !== null) {
          entry.status = { kind: 'queued', seq, value };
          this.changed(entry);
        }
        return;
      }
      // The held value: sent only in the same run while the variable can still be written. enqueueForBinder settles old
      // writes before switching runs, so same is always true here (kept as a guard)
      const same =
        this.sources.variables.state.get().session === entry.session &&
        this.sources.variables.runEpoch() === entry.epoch;
      if (same && this.block(entry.ref) === null) {
        this.send(entry, next.value);
        return;
      }
      // Not sent. What was shown was the unsent value, so clear it (the result of mine, which was received, does not
      // appear in the status field)
      entry.pending = null;
      entry.shown = null;
      entry.status = { kind: 'dropped', message: DROPPED_MESSAGE };
      entry.invalidInfo = undefined;
      this.changed(entry);
    };
    /** Settled (applied, failed, refused, no answer): no further result will come. */
    const settled = (status: WriteStatus) => {
      if (entry.sending === mine) {
        // Ended before it was received: do not send the held next value either (it would be refused for the same
        // reason)
        entry.sending = null;
        entry.queued = null;
      }
      if (entry.last === mine) {
        entry.last = null;
        entry.pending = null;
      }
      if (entry.shown === mine) entry.status = status;
      this.changed(entry);
    };
    // A synchronous subscriber can close the client or switch runs on the sending notification.
    this.changed(entry);
    if (
      this.sources.connectionEpoch() !== epoch ||
      this.sources.session.get()?.id !== entry.session ||
      this.sources.variables.state.get().session !== entry.session ||
      this.sources.variables.runEpoch() !== entry.epoch ||
      this.block(entry.ref) !== null
    ) {
      settled({ kind: 'dropped', message: DROPPED_MESSAGE });
      return;
    }
    const failWith = (error: unknown) =>
      settled(
        error instanceof WriteError
          ? { kind: error.kind, message: error.message, code: error.code }
          : { kind: 'no-answer', message: String(error), code: null },
      );
    this.sources.variables
      .enqueueForBinder({ [peer]: { [name]: value } }, (seq) => accepted(seq))
      .then((operation) => {
        accepted(null);
        settled({ kind: 'applied', atMs: operation.peers[peer]?.appliedAtMs ?? null });
      }, failWith);
  }
}

function sameBound(a: BoundVariable, b: BoundVariable): boolean {
  return (
    a.info === b.info &&
    a.availability === b.availability &&
    a.reading === b.reading &&
    a.block === b.block &&
    a.launcherReason?.code === b.launcherReason?.code &&
    a.launcherReason?.message === b.launcherReason?.message &&
    a.writeStatus === b.writeStatus &&
    a.pending === b.pending &&
    sameCondition(a.condition, b.condition)
  );
}

/** One bind. Rebuilds state whenever the client's state or the write status changes. */
class Binding implements VariableBinding {
  readonly state: Readable<BoundVariable>;
  private readonly value: Writable<BoundVariable>;
  private readonly stops: (() => void)[] = [];
  private watch: VariableWatch | null = null;
  private stopWatch: (() => void) | null = null;
  private open = true;

  constructor(
    private readonly binder: VariableBinder,
    readonly ref: VariableRef,
    private readonly options: BindOptions,
  ) {
    const { sources } = binder;
    if (options.visible ?? true) this.openWatch();
    this.value = new Writable(this.compute(), sameBound, sources.onError);
    const refresh = () => this.refresh();
    this.stops.push(
      sources.variables.state.subscribe(refresh),
      sources.ready.subscribe(refresh),
      sources.session.subscribe(refresh),
      binder.onChange(ref, refresh),
    );
    this.state = {
      // Built from the current state on every read (never returns a stale status, even if another subscriber was called
      // first)
      get: () => {
        this.refresh();
        return this.value.get();
      },
      subscribe: (listener) => {
        let active = true;
        const off = this.value.subscribe((v) => {
          if (!active || !this.open) return;
          listener(v);
        });
        return () => {
          if (!active) return;
          active = false;
          off();
        };
      },
    };
  }

  private refresh(): void {
    if (this.open) this.value.set(this.compute());
  }

  private compute(): BoundVariable {
    const { binder, ref } = this;
    const { sources } = binder;
    const variables = sources.variables.state.get();
    const info = binder.find(ref);
    const reading = this.watch?.value(ref);
    const condition = valueCondition({
      status: variables.status,
      known: info !== undefined,
      reading,
      connected: binder.connected(),
      peerConnected: binder.peerConnected(ref.peer),
      // A reason while still ready means reading values keeps failing (the value is the last one read)
      readFailing: variables.status === 'ready' && variables.reason !== null,
      awaitingRefresh: sources.variables.isStale(ref),
      pauseStopPoint: pauseStopPointOf(sources.session.get()),
    });
    const pending = binder.pending(ref);
    const block = this.blockOf(info, reading, pending);
    return {
      ref,
      info,
      availability: variables.availability.get(ref.peer)?.get(ref.name) ?? 'unknown',
      reading,
      condition,
      block,
      launcherReason: block === 'launcher' ? binder.launcherReason() : null,
      writeStatus: binder.status(ref),
      pending,
    };
  }

  private blockOf(
    info: VariableInfo | undefined,
    reading: VariableReading | undefined,
    pending: WriteValue | null,
  ): WriteBlock | null {
    const base = this.binder.block(this.ref);
    if (base !== null) return base;
    if (this.options.needsRange && info && !hasRange(info)) return 'no-range';
    if (this.options.needsValue && reading === undefined && pending === null) return 'no-value';
    return null;
  }

  private openWatch(): void {
    const { periodMs, history } = this.options;
    const watch = this.binder.sources.variables.watch([this.ref], { periodMs, history });
    this.watch = watch;
    this.stopWatch = watch.values.subscribe(() => this.refresh());
  }

  private closeWatch(): void {
    this.stopWatch?.();
    this.stopWatch = null;
    this.watch?.close();
    this.watch = null;
  }

  history(): HistoryPoint[] {
    return this.options.history && this.watch ? this.watch.history(this.ref) : [];
  }

  write(value: WriteValue): void {
    if (!this.open) return;
    if (this.compute().block !== null) return;
    this.binder.write(this.ref, value);
  }

  reject(message: string): void {
    if (this.open) this.binder.reject(this.ref, message);
  }

  clearInvalid(): void {
    if (this.open) this.binder.clearInvalid(this.ref);
  }

  setVisible(visible: boolean): void {
    if (!this.open || visible === (this.watch !== null)) return;
    if (visible) this.openWatch();
    else this.closeWatch();
    this.refresh();
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    for (const stop of this.stops) stop();
    this.closeWatch();
  }
}
