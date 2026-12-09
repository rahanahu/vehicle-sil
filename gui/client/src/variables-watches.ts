import { ErrorSink, Writable } from './values';
import { HistoryStore } from './variables-history';
import {
  Fields,
  HISTORY_MAX,
  WATCH_PERIODS_MS,
  VariableReading,
  VariableRef,
  VariableValue,
  VariableWatch,
  WatchOptions,
  WatchValues,
  isObject,
  keyOf,
  numberOrNull,
} from './variables-types';

/**
 * Size limit of one watch message (bytes; the server closes the connection on a message over 256 KiB). Above it, ask
 * for "all".
 */
const WATCH_MESSAGE_BYTES = 200 * 1024;
/** Default limit on variables named in one subscription (beyond it, that subscription asks for "all"). */
const WATCH_VARIABLES = 2000;

/** Byte count in UTF-8. */
function utf8Length(textValue: string): number {
  let bytes = 0;
  for (let i = 0; i < textValue.length; i++) {
    const code = textValue.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3; // Each half of a surrogate pair counts as 3 (an overestimate)
  }
  return bytes;
}

/** The inside of one watch (what the user holds). */
interface Handle {
  /** The variables watched (null: all). */
  keys: Set<string> | null;
  periodMs: number;
  history: number;
  values: Writable<WatchValues>;
}

/** One server subscription (one per interval). */
interface Bucket {
  id: number;
  periodMs: number;
  /** Canonical serialized target variables for this bucket (independent of `id`). null: nothing requested. */
  askedKey: string | null;
}

/** Latest paused `values` frame observed for a watch bucket. */
export interface PausedSettlement {
  readonly simMs: number;
  readonly frameGen: number;
}

export interface WatchLimits {
  watch_period_ms_min?: number;
  watch_period_ms_max?: number;
  watch_variables?: number;
}

export interface WatchRegistryHost {
  send(message: unknown): unknown;
  onError: ErrorSink;
  limits: () => WatchLimits;
  defaultWatchPeriodMs: number;
  clearProblem: () => void;
  onMinPeriodChange?: (minPeriodMs: number | null) => void;
  onSync?: () => void;
}

/**
 * Aggregates user variable watches into per-period server subscriptions, caches latest readings, tracks
 * reconnect-stale keys, and updates per-variable histories.
 */
export class WatchRegistry {
  private readonly handles = new Set<Handle>();
  private readonly buckets = new Map<number, Bucket>();
  private readonly readings = new Map<string, VariableReading>();
  /** Latest `frameGen` when each variable key appeared in a `values` frame. */
  private readonly readingFrameGens = new Map<string, number>();
  /** Latest paused `values` frame received per server `watch_id`. */
  private readonly pausedByWatchId = new Map<number, PausedSettlement>();
  /** Cached keys kept across a reconnect until a post-reconnect `values` sample arrives. */
  private readonly awaitingRefresh = new Set<string>();
  private readonly histories = new HistoryStore();
  /** Variables someone watches (null: a watch observes all). */
  private watched: Set<string> | null = new Set();
  private nextId = 1;
  private frameGen = 0;
  private syncQueued = false;

  constructor(private readonly host: WatchRegistryHost) {}

  /** Messages sent right after connecting (after authentication): all current subscriptions. */
  resume(): unknown[] {
    this.syncQueued = false;
    this.markAwaitingRefresh();
    const messages: unknown[] = [];
    for (const [periodMs, wanted] of this.wanted()) {
      const bucket = this.bucket(periodMs);
      const { message, variablesKey } = this.watchPayload(bucket, wanted);
      bucket.askedKey = variablesKey;
      messages.push(message);
    }
    for (const [periodMs, bucket] of this.buckets) {
      if (!messages.some((m) => (m as { id: number }).id === bucket.id)) {
        this.buckets.delete(periodMs);
        this.pausedByWatchId.delete(bucket.id);
      }
    }
    this.host.onSync?.();
    return messages;
  }

  markAwaitingRefresh(): void {
    this.pausedByWatchId.clear();
    for (const key of this.readings.keys()) this.awaitingRefresh.add(key);
  }

  clearAwaitingRefresh(): void {
    this.awaitingRefresh.clear();
  }

  clearReadingsAndHistories(): void {
    this.readings.clear();
    this.readingFrameGens.clear();
    this.pausedByWatchId.clear();
    this.awaitingRefresh.clear();
    this.histories.clear();
  }

  deferClearHandleValues(): () => void {
    const notifyWatches = [...this.handles].map((handle) => handle.values.setDeferred({}));
    return () => {
      for (const notify of notifyWatches) notify();
    };
  }

  isStale(ref: VariableRef): boolean {
    return this.awaitingRefresh.has(keyOf(ref.peer, ref.name));
  }

  currentFrameGen(): number {
    return this.frameGen;
  }

  readingFrameGen(ref: VariableRef): number | null {
    return this.readingFrameGens.get(keyOf(ref.peer, ref.name)) ?? null;
  }

  pausedSettlementFor(ref: VariableRef): PausedSettlement | null {
    if (this.syncQueued) return null;
    const periodMs = this.owningPeriodFor(keyOf(ref.peer, ref.name));
    if (periodMs === null) return null;
    const bucket = this.buckets.get(periodMs);
    if (!bucket || bucket.askedKey === null) return null;
    return this.pausedByWatchId.get(bucket.id) ?? null;
  }

  private hasActiveBucketId(watchId: number): boolean {
    for (const bucket of this.buckets.values()) {
      if (bucket.id === watchId && bucket.askedKey !== null) return true;
    }
    return false;
  }

  takeValues(message: Fields, touched: Set<string>, onSimMs: (simMs: number) => void): boolean {
    const peers = message['peers'];
    if (!isObject(peers)) return false;
    const gen = ++this.frameGen;
    const simMs = numberOrNull(message['sim_ms']);
    if (simMs !== null) onSimMs(simMs);
    const paused = message['paused'] === true;
    const holding = message['holding'] === true;
    const watchId = numberOrNull(message['watch_id']);
    if (watchId !== null) {
      if (paused && !holding && simMs !== null && this.hasActiveBucketId(watchId)) {
        this.pausedByWatchId.set(watchId, { simMs, frameGen: gen });
      } else {
        this.pausedByWatchId.delete(watchId);
      }
    }
    for (const [peer, entry] of Object.entries(peers)) {
      if (!isObject(entry) || !isObject(entry['values'])) continue;
      const sampleMs = numberOrNull(entry['sample_ms']) ?? 0;
      for (const [name, raw] of Object.entries(entry['values'])) {
        const value: VariableValue =
          typeof raw === 'boolean' || (typeof raw === 'number' && Number.isFinite(raw))
            ? raw
            : null;
        const key = keyOf(peer, name);
        // Do not keep variables nobody watches (values arriving right after a stop, extras of an "all" subscription)
        if (this.watched !== null && !this.watched.has(key)) continue;
        if (!holding) this.readingFrameGens.set(key, gen);
        const refreshed = this.awaitingRefresh.delete(key);
        const before = this.readings.get(key);
        if (
          before &&
          before.sampleMs === sampleMs &&
          before.simMs === simMs &&
          before.paused === paused &&
          Object.is(before.value, value)
        ) {
          if (refreshed) touched.add(key);
          continue;
        }
        this.readings.set(key, { value, sampleMs, simMs, paused });
        touched.add(key);
        this.histories.record(key, sampleMs, value);
      }
    }
    return true;
  }

  /** Rebuilds values of the watches that observe the changed variables (all watches if touched is null). */
  publish(touched: Set<string> | null, current: () => boolean = () => true): void {
    for (const handle of [...this.handles]) {
      if (!current()) return;
      if (!this.handles.has(handle)) continue;
      if (touched !== null && handle.keys !== null) {
        let hit = false;
        for (const key of handle.keys) {
          if (touched.has(key)) {
            hit = true;
            break;
          }
        }
        if (!hit) continue;
      }
      handle.values.set(this.valuesOf(handle));
    }
  }

  minPeriodMs(): number | null {
    let min: number | null = null;
    for (const handle of this.handles) {
      if (handle.keys !== null && handle.keys.size === 0) continue;
      if (min === null || handle.periodMs < min) min = handle.periodMs;
    }
    return min;
  }

  watch(variables: readonly VariableRef[] | 'all', options: WatchOptions = {}): VariableWatch {
    const history = options.history ?? 0;
    const handle: Handle = {
      keys: variables === 'all' ? null : new Set(variables.map((v) => keyOf(v.peer, v.name))),
      periodMs: this.period(options.periodMs ?? this.host.defaultWatchPeriodMs),
      // A non-number or a negative value means 0 (keep none)
      history: Number.isFinite(history)
        ? Math.max(0, Math.min(Math.floor(history), HISTORY_MAX))
        : 0,
      values: new Writable<WatchValues>({}, Object.is, this.host.onError),
    };
    this.handles.add(handle);
    this.forget();
    handle.values.set(this.valuesOf(handle));
    this.queueSync();
    this.host.onMinPeriodChange?.(this.minPeriodMs());
    let open = true;
    const mine = (ref: VariableRef) => {
      const key = keyOf(ref.peer, ref.name);
      return open && (handle.keys === null || handle.keys.has(key)) ? key : null;
    };
    return {
      values: handle.values.readonly(),
      value: (ref) => {
        const key = mine(ref);
        return key === null ? undefined : this.readings.get(key);
      },
      history: (ref) => {
        const key = mine(ref);
        return key === null ? [] : this.histories.last(key, handle.history);
      },
      close: () => {
        if (!open) return;
        open = false;
        this.handles.delete(handle);
        this.forget();
        this.queueSync();
        this.host.onMinPeriodChange?.(this.minPeriodMs());
      },
    };
  }

  resyncWatches(): void {
    this.syncQueued = false;
    this.pausedByWatchId.clear();
    const wanted = this.wanted();
    for (const [periodMs, bucket] of [...this.buckets]) {
      if (!wanted.has(periodMs)) {
        this.buckets.delete(periodMs);
        if (bucket.askedKey !== null) this.host.send({ type: 'unwatch', id: bucket.id });
      } else {
        bucket.askedKey = null;
      }
    }
    this.sync();
  }

  private valuesOf(handle: Handle): WatchValues {
    const out: Record<string, Record<string, VariableReading>> = {};
    const add = (key: string, reading: VariableReading) => {
      const cut = key.indexOf('\u0000');
      (out[key.slice(0, cut)] ??= {})[key.slice(cut + 1)] = reading;
    };
    if (handle.keys === null) {
      for (const [key, reading] of this.readings) add(key, reading);
    } else {
      for (const key of handle.keys) {
        const reading = this.readings.get(key);
        if (reading) add(key, reading);
      }
    }
    return out;
  }

  /**
   * Turns a requested interval into the longest of WATCH_PERIODS_MS that is not longer, kept within the server's range
   * (lower and upper limit).
   */
  private period(wanted: number): number {
    const limits = this.host.limits();
    const min = limits.watch_period_ms_min ?? WATCH_PERIODS_MS[0];
    const max = limits.watch_period_ms_max ?? WATCH_PERIODS_MS[WATCH_PERIODS_MS.length - 1] ?? min;
    let chosen: number = WATCH_PERIODS_MS[0];
    for (const period of WATCH_PERIODS_MS) if (period <= wanted) chosen = period;
    return Math.min(Math.max(chosen, min), Math.max(max, min));
  }

  /** Recounts who watches what, and drops the values of variables nobody watches and histories nobody requests. */
  private forget(): void {
    let all = false;
    let allHistory = 0;
    const seen = new Set<string>();
    const named = new Map<string, number>();
    for (const handle of this.handles) {
      if (handle.keys === null) {
        all = true;
        allHistory = Math.max(allHistory, handle.history);
        continue;
      }
      for (const key of handle.keys) {
        seen.add(key);
        if (handle.history > 0) named.set(key, Math.max(named.get(key) ?? 0, handle.history));
      }
    }
    this.watched = all ? null : seen;
    this.histories.syncDemands(allHistory, named);
    if (all) return;
    for (const key of this.readings.keys()) {
      if (!seen.has(key)) {
        this.readings.delete(key);
        this.readingFrameGens.delete(key);
        this.awaitingRefresh.delete(key);
      }
    }
  }

  /** Returns the period bucket that owns `key` under the same rules as `wanted()`, or null if unwatched. */
  private owningPeriodFor(key: string): number | null {
    let allPeriod: number | null = null;
    let keyPeriod: number | null = null;
    for (const handle of this.handles) {
      if (handle.keys === null) {
        allPeriod = allPeriod === null ? handle.periodMs : Math.min(allPeriod, handle.periodMs);
      } else if (handle.keys.has(key)) {
        keyPeriod = keyPeriod === null ? handle.periodMs : Math.min(keyPeriod, handle.periodMs);
      }
    }
    if (allPeriod !== null && (keyPeriod === null || allPeriod <= keyPeriod)) {
      return allPeriod;
    }
    return keyPeriod;
  }

  /**
   * Per interval, the variables to request (null: all). A variable goes to the shortest interval among the watches that
   * observe it.
   */
  private wanted(): Map<number, Set<string> | null> {
    const fastest = new Map<string, number>();
    let allPeriod: number | null = null;
    for (const handle of this.handles) {
      if (handle.keys === null) {
        allPeriod = Math.min(allPeriod ?? Infinity, handle.periodMs);
        continue;
      }
      for (const key of handle.keys) {
        fastest.set(key, Math.min(fastest.get(key) ?? Infinity, handle.periodMs));
      }
    }
    const out = new Map<number, Set<string> | null>();
    if (allPeriod !== null) out.set(allPeriod, null);
    const limit = this.host.limits().watch_variables ?? WATCH_VARIABLES;
    for (const [key, periodMs] of fastest) {
      // If an "all" subscription has the same or a shorter interval, the values arrive there
      if (allPeriod !== null && allPeriod <= periodMs) continue;
      const keys = out.get(periodMs);
      if (keys === undefined) out.set(periodMs, new Set([key]));
      else keys?.add(key);
    }
    // Beyond the number that can be named, that interval asks for all (and uses only the watched variables on receipt)
    for (const [periodMs, keys] of out) if (keys && keys.size > limit) out.set(periodMs, null);
    return out;
  }

  private bucket(periodMs: number): Bucket {
    let bucket = this.buckets.get(periodMs);
    if (!bucket) {
      bucket = { id: this.nextId++, periodMs, askedKey: null };
      this.buckets.set(periodMs, bucket);
    }
    return bucket;
  }

  private watchPayload(
    bucket: Bucket,
    wanted: Set<string> | null,
  ): { message: unknown; variablesKey: string } {
    const make = (variables: unknown) => ({
      type: 'watch',
      id: bucket.id,
      variables,
      period_ms: bucket.periodMs,
    });
    if (wanted === null) return { message: make('all'), variablesKey: '"all"' };
    const list = [...wanted].sort().map((key) => {
      const cut = key.indexOf('\u0000');
      return { peer: key.slice(0, cut), name: key.slice(cut + 1) };
    });
    const named = make(list);
    if (utf8Length(JSON.stringify(named)) > WATCH_MESSAGE_BYTES) {
      return { message: make('all'), variablesKey: '"all"' };
    }
    return { message: named, variablesKey: JSON.stringify(list) };
  }

  /** After watches were added or removed, brings the server subscriptions in line, once for all changes. */
  private queueSync(): void {
    if (this.syncQueued) return;
    this.syncQueued = true;
    queueMicrotask(() => {
      if (!this.syncQueued) return;
      this.syncQueued = false;
      this.sync();
    });
  }

  private sync(): void {
    const wanted = this.wanted();
    for (const [periodMs, bucket] of [...this.buckets]) {
      if (wanted.has(periodMs)) continue;
      this.buckets.delete(periodMs);
      this.pausedByWatchId.delete(bucket.id);
      if (bucket.askedKey !== null) this.host.send({ type: 'unwatch', id: bucket.id });
    }
    for (const [periodMs, keys] of wanted) {
      const bucket = this.bucket(periodMs);
      const { variablesKey } = this.watchPayload(bucket, keys);
      if (variablesKey === bucket.askedKey) continue;
      if (bucket.askedKey !== null) {
        // Rotate bucket id so in-flight `values` frames from the previous variable set cannot
        // falsely satisfy paused settlement for newly added variables.
        const oldId = bucket.id;
        this.pausedByWatchId.delete(oldId);
        this.host.send({ type: 'unwatch', id: oldId });
        bucket.id = this.nextId++;
      }
      const { message } = this.watchPayload(bucket, keys);
      bucket.askedKey = variablesKey;
      this.host.clearProblem(); // Requested again: the earlier refusal no longer applies
      this.host.send(message);
    }
    this.host.onSync?.();
  }
}
